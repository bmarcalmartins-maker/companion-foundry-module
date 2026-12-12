import { MODULE_ID, chaveDaPonte } from "./settings.js";
import { listItems, listPacks } from "./compendium.js";
import {
  agendarEstado,
  crachasApagadosHaPouco,
  getCompanionItemId,
  isSyncableItem,
  reportCreatedEffects,
  reportItemEffects,
} from "./equip-sync.js";
import { readActor } from "./actor-read.js";
import { exportarAtor, importarAtor } from "./arquivo-de-ator.js";
import { pedirMagia } from "./magia-falada.js";
import { receberComandoDeAudio } from "./trilhas-foundry.js";
import { comandoDeCombate } from "./iniciativa-foundry.js";
import { receberComandoDeSaque } from "./saque-foundry.js";
import { segurarFicha, soltarFicha } from "./live-sync.js";
import { criarFila } from "./fila-por-ator.js";
import { aplicarMoedasDoCompanion } from "./moedas-sync.js";
import { LIMITE_DE_SINTONIA, fraseDoLimiteDeSintonia, pedidoDeSintonia, planejarInventario } from "./plano-inventario.js";
import { chavesDoHint, slugify, uuidDoHint } from "./casar-compendio.js";

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_MS = 45_000;
const MAX_LOGS = 50;
/** Show a reconnect toast on the 1st attempt of a down cycle, then every Nth. */
const NOTIFY_EVERY_ATTEMPTS = 5;
/** System SRD pack — wins name collisions when resolving `compendium_hint`. */
const SYSTEM_PACK = "dnd5e.items";

/**
 * WebSocket client that connects the Foundry GM session to the bridge Worker.
 *
 * - Authenticates with `?key=` (browsers can't set headers on a WebSocket).
 * - Reconnects with exponential backoff (1s → 30s).
 * - Sends a lightweight heartbeat so idle connections survive proxy timeouts.
 * - Executes `actor.{create,update,delete}` commands and replies, keyed by `request_id`.
 *
 * Payloads arrive already shaped as dnd5e v5 Actor data (built by the Companion
 * Edge Function from the npc/stat_block — see FOUNDRY-DND5E-V5-SCHEMA.md).
 */
export class BridgeClient {
  constructor() {
    this.ws = null;
    /** @type {"disconnected"|"connecting"|"connected"} */
    this.status = "disconnected";
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.logs = [];
    /** @type {Promise<Map<string, {pack: object, id: string}>>|null} lazy slug→entry index */
    this.compendiumIndex = null;
    // FVT-07 (LOTE 08): um comando por actor de cada vez (fila-por-ator.js).
    this.fila = criarFila();
  }

  get bridgeUrl() {
    return game.settings.get(MODULE_ID, "bridgeUrl");
  }

  get apiKey() {
    return chaveDaPonte();
  }

  log(message) {
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    this.logs.push(line);
    if (this.logs.length > MAX_LOGS) this.logs.shift();
    console.log(`${MODULE_ID} | ${message}`);
  }

  /* -------------------------------------------- */
  /*  Connection lifecycle                        */
  /* -------------------------------------------- */

  connect() {
    if (this.status === "connected" || this.status === "connecting") return;

    const key = this.apiKey;
    if (!key) {
      ui.notifications.warn(game.i18n.localize("CFB.Notify.NoApiKey"));
      this.log("no API key configured — aborting connect");
      return;
    }

    this.intentionalClose = false;
    this.status = "connecting";
    this.log(`connecting to ${this.bridgeUrl}`);

    let socket;
    try {
      socket = new WebSocket(`${this.bridgeUrl}?key=${encodeURIComponent(key)}`);
    } catch (err) {
      this.log(`connect error: ${err?.message ?? err}`);
      this.status = "disconnected";
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;
    socket.addEventListener("open", () => this.#onOpen());
    socket.addEventListener("message", (ev) => this.#onMessage(ev));
    socket.addEventListener("close", (ev) => this.#onClose(ev));
    socket.addEventListener("error", () => this.log("websocket error"));
  }

  disconnect() {
    this.intentionalClose = true;
    this.#clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "client disconnect");
      } catch {
        /* already closing */
      }
    }
    this.ws = null;
    this.status = "disconnected";
    this.log("disconnected (manual)");
  }

  reconnect() {
    this.disconnect();
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this.connect();
  }

  scheduleReconnect() {
    if (this.intentionalClose) return;
    const delay = Math.min(BASE_BACKOFF_MS * 2 ** this.reconnectAttempt, MAX_BACKOFF_MS);
    const seconds = Math.round(delay / 1000);
    // The internal log records every attempt, but the on-screen toast would spam
    // the GM during a long outage — so notify only on the first failure of a down
    // cycle (attempt 0, reset on connect/reconnect) and then every 5th attempt.
    this.log(`reconnecting in ${seconds}s (attempt ${this.reconnectAttempt + 1})`);
    if (this.reconnectAttempt % NOTIFY_EVERY_ATTEMPTS === 0) {
      ui.notifications.warn(game.i18n.format("CFB.Notify.Reconnecting", { seconds }));
    }
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  #onOpen() {
    this.status = "connected";
    this.reconnectAttempt = 0;
    this.log("connected");
    ui.notifications.info(game.i18n.localize("CFB.Notify.Connected"));
    this.#startHeartbeat();
  }

  #onClose(event) {
    this.#clearTimers();
    this.status = "disconnected";
    this.ws = null;
    if (this.intentionalClose) return;
    // 4000 = a ponte trocou esta conexão por uma mais nova (outra janela de
    // GM). Reconectar derrubaria a outra, que derrubaria esta, a cada ~1 s.
    // Fica desligado; "Reconectar" no status do módulo retoma se for preciso.
    if (event?.code === 4000) {
      this.log("conexão substituída por outra janela de GM — sem reconectar");
      ui.notifications.info(game.i18n.localize("CFB.Notify.Substituido"));
      return;
    }
    this.log(`connection closed (code ${event?.code ?? "?"})`);
    ui.notifications.warn(game.i18n.localize("CFB.Notify.Disconnected"));
    this.scheduleReconnect();
  }

  /* -------------------------------------------- */
  /*  Heartbeat / timers                          */
  /* -------------------------------------------- */

  #startHeartbeat() {
    this.#clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try {
          this.ws.send("ping");
        } catch {
          /* will surface via close */
        }
      }
    }, HEARTBEAT_MS);
  }

  #clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  #clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  #clearTimers() {
    this.#clearHeartbeat();
    this.#clearReconnect();
  }

  /* -------------------------------------------- */
  /*  Messaging                                   */
  /* -------------------------------------------- */

  send(payload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  async #onMessage(event) {
    const raw = event.data;
    if (typeof raw !== "string" || raw === "pong") return;

    let cmd;
    try {
      cmd = JSON.parse(raw);
    } catch {
      return;
    }
    if (cmd?.type === "pong") return;
    if (!cmd?.request_id || !cmd?.action) return;

    await this.#handleCommand(cmd);
  }

  async #handleCommand(cmd) {
    const { request_id, action, actor_id, payload, params } = cmd;
    this.log(`← ${action}${actor_id ? ` (${actor_id})` : ""}`);
    try {
      let result;
      switch (action) {
        case "actor.create":
          result = await this.#createActor(payload);
          break;
        // FVT-07 (LOTE 08): os comandos de um mesmo actor em FILA. As
        // mensagens chegam sem esperar a anterior; sem fila, dois inventários
        // do mesmo personagem se intercalavam e o mais velho podia ficar.
        case "actor.update":
          result = await this.fila(String(actor_id), () => this.#updateActor(actor_id, payload));
          break;
        case "actor.delete":
          result = await this.fila(String(actor_id), () => this.#deleteActor(actor_id));
          break;
        // v1.27.0 (FILA AI): o arquivo do personagem (arquivo-de-ator.js). O
        // Companion guarda a ficha inteira antes de apagar o ator, e a manda
        // de volta ao restaurar. Na fila do ator: exportada no meio de uma
        // troca de inventário, sairia pela metade.
        case "actor.exportar":
          result = await this.fila(String(actor_id), () => exportarAtor(actor_id));
          break;
        case "actor.importar":
          result = await this.fila(String(payload?.ficha?._id ?? payload?.arquivamento_id ?? "importar"), () => importarAtor(payload));
          break;
        // IMPL-47: a ficha JÁ CALCULADA pelo dnd5e (efeitos aplicados). Só
        // leitura. Volta sob `data`, como os comandos do compêndio. Na fila
        // também: lida no meio de uma troca de inventário, sairia pela metade.
        case "actor.read":
          result = { data: await this.fila(String(actor_id), () => readActor(actor_id, MODULE_ID)) };
          break;
        // LEITURA (FASE 1). Devolvem sob `data` — é o campo que o Durable
        // Object repassa ao Companion; `actor_id` (usado pelos actor.*) não
        // existe aqui e some do JSON sozinho.
        case "compendium.packs":
          result = { data: await listPacks() };
          break;
        case "compendium.items":
          result = { data: await listItems(params ?? {}) };
          break;
        // v1.12.0: a magia falada. Passa o pedido ao jogador dono do ator e
        // responde na hora (entregue ou não); o toque dele volta depois, pela
        // entrada (op magia.resultado). Fora da fila do ator: não mexe nele.
        case "magia.pedir":
          result = pedirMagia({ actor_id, payload });
          break;
        // v1.19.0: a música (trilhas.js). Responde na hora ("recebido"); a
        // playlist muda numa fila e o resultado volta pela entrada (op
        // trilha.resultado). Fora da fila dos atores: não mexe em nenhum.
        case "audio.comando":
          result = { data: receberComandoDeAudio(payload) };
          break;
        // v1.23.0: a iniciativa falada (iniciativa-foundry.js): a lista da
        // cena, abrir o combate, rolar pelo Companion, começar. Responde na
        // hora; quem rolou volta pela entrada (op iniciativa.rolou). Fora da
        // fila dos atores: mexe no combate, não num ator.
        case "combate.comando":
          result = { data: await comandoDeCombate(payload) };
          break;
        // v1.25.0: o saque (saque-foundry.js): o pedido, a revista liberada,
        // o resultado (só ao GM), o revelado (a janela do jogador) e o fim.
        // Responde na hora ("recebido"); os cliques voltam pela edge
        // foundry-saque. Fora da fila dos atores: não mexe em nenhum.
        case "saque.comando":
          result = { data: receberComandoDeSaque(payload) };
          break;
        default:
          throw new Error(`unknown action: ${action}`);
      }
      this.send({ request_id, ok: true, ...result });
      this.log(`→ ok ${action}${result?.actor_id ? ` (${result.actor_id})` : ""}`);
    } catch (err) {
      const message = err?.message ?? String(err);
      this.send({ request_id, ok: false, error: message });
      this.log(`→ error ${action}: ${message}`);
      console.error(`${MODULE_ID} |`, err);
    }
  }

  /* -------------------------------------------- */
  /*  Compendium resolution                       */
  /* -------------------------------------------- */

  /**
   * Build (lazily, once per session) a slug → {pack, id} index over every Item
   * compendium. The system SRD pack wins name collisions, other dnd5e packs come
   * next, world/module packs last. Reload (F5) picks up newly installed packs.
   */
  #getCompendiumIndex() {
    this.compendiumIndex ??= this.#buildCompendiumIndex().catch((err) => {
      this.compendiumIndex = null; // allow retry on next sync
      throw err;
    });
    return this.compendiumIndex;
  }

  async #buildCompendiumIndex() {
    const priority = (p) => (p.collection === SYSTEM_PACK ? 0 : p.metadata?.packageName === "dnd5e" ? 1 : 2);
    const packs = game.packs.filter((p) => p.documentName === "Item").sort((a, b) => priority(a) - priority(b));

    const index = new Map();
    for (const pack of packs) {
      try {
        for (const entry of await pack.getIndex()) {
          const slug = slugify(entry.name);
          if (slug && !index.has(slug)) index.set(slug, { pack, id: entry._id });
        }
      } catch (err) {
        this.log(`compendium index failed for ${pack.collection}: ${err?.message ?? err}`);
      }
    }
    this.log(`compendium index built (${index.size} items)`);
    return index;
  }

  /**
   * Resolve a payload item against the compendiums via its `compendium_hint`.
   * uuid first (FVT-15), then exact slug match — source_key without the source
   * prefix, the whole source_key, then the name (casar-compendio.js; equipping
   * the wrong item is worse than a shell). On a match, returns the full compendium item
   * (system, ActiveEffects, activities) with the Companion's fields on top;
   * returns null to fall back to the payload shell.
   */
  async #resolveFromCompendium(item) {
    const hint = item?.flags?.[MODULE_ID]?.compendium_hint;
    if (!hint) return null;

    // FVT-15 (LOTE 08): o item exato escolhido no espelho do compêndio. Pelo
    // nome, o pack do sistema ganhava do pack da campanha — outro item, outros
    // efeitos. (`fromUuid` é global no Foundry; na falta dele, segue pelo nome.)
    let doc = null;
    const uuid = uuidDoHint(hint);
    const resolverUuid = foundry.utils?.fromUuid ?? globalThis.fromUuid;
    if (uuid && typeof resolverUuid === "function") {
      try {
        const achado = await resolverUuid(uuid);
        if (achado instanceof Item) doc = achado;
      } catch (err) {
        this.log(`compendium uuid ${uuid} não resolveu: ${err?.message ?? err}`);
      }
    }
    if (!doc) {
      const index = await this.#getCompendiumIndex();
      const match = chavesDoHint(hint).map((chave) => index.get(chave)).find(Boolean);
      if (!match) return null;
      doc = await match.pack.getDocument(match.id);
    }
    if (!doc) return null;

    const data = doc.toObject();
    delete data._id;

    // Companion fields win over the compendium copy:
    if (item.name) data.name = item.name; // display name (may be PT)
    if (item.system?.quantity !== undefined && "quantity" in (data.system ?? {})) {
      data.system.quantity = item.system.quantity;
    }
    if (item.system?.equipped !== undefined && "equipped" in (data.system ?? {})) {
      data.system.equipped = item.system.equipped;
    }
    // ITEM NÃO IDENTIFICADO (1.18.0): a identificação do Companion vale no item
    // do compêndio também (o nome continua o verdadeiro; o dnd5e mostra a
    // fachada no nome preparado).
    if (typeof item.system?.identified === "boolean" && "identified" in (data.system ?? {})) {
      data.system.identified = item.system.identified;
      if (item.system.unidentified && typeof item.system.unidentified === "object") {
        data.system.unidentified = { ...(data.system.unidentified ?? {}), ...item.system.unidentified };
      }
    }
    // SINTONIA (1.26.0): o pedido do jogador no Companion vale no item do
    // compêndio também. `item.system.attuned` já passou pelo limite do ator
    // (#updateActorSegurado grava nele a decisão do plano).
    if (
      pedidoDeSintonia(item.flags?.[MODULE_ID]?.sintonia) &&
      typeof item.system?.attuned === "boolean" &&
      "attuned" in (data.system ?? {})
    ) {
      data.system.attuned = item.system.attuned;
    }
    // Keep compendium art unless the Companion sent a non-placeholder image of its own.
    if (item.img && !item.img.startsWith("icons/svg/")) data.img = item.img;
    // Payload flags merge on top — item_id/synced markers drive idempotent re-sync.
    data.flags = foundry.utils.mergeObject(data.flags ?? {}, item.flags ?? {}, { inplace: false });
    // Marca de "veio do compêndio": só item resolvido de verdade conta os
    // efeitos ao Companion na criação (ver #updateActor).
    data.flags[MODULE_ID] = { ...(data.flags[MODULE_ID] ?? {}), compendio: true };

    return data;
  }

  /**
   * Resolve compendium hints (when present) then tag everything as bridge-managed.
   * Any miss or error falls back to the payload shell for that item — nothing breaks.
   */
  async #prepareItems(items) {
    if (!Array.isArray(items)) return items;
    const prepared = [];
    for (const item of items) {
      let resolved = null;
      // EFEITOS DO MESTRE (1.26.0): item cujos bônus o Mestre escreveu no
      // Companion (`flags.efeitos`) NÃO passa pelo compêndio: o item de lá
      // traria os efeitos dele por cima dos do Mestre. Vai a casca, inteira.
      const hint = temEfeitosDoMestre(item) ? null : item?.flags?.[MODULE_ID]?.compendium_hint;
      if (hint) {
        try {
          resolved = await this.#resolveFromCompendium(item);
        } catch (err) {
          console.error(`${MODULE_ID} | compendium resolve failed for "${item?.name}"`, err);
        }
        console.log(
          `${MODULE_ID} | item "${item?.name}" hint=${hint.source_key ?? slugify(hint.name)} → ${resolved ? "matched" : "fallback"}`
        );
      }
      prepared.push(resolved ?? item);
    }
    return this.#tagItems(prepared);
  }

  /* -------------------------------------------- */
  /*  Actor handlers                              */
  /* -------------------------------------------- */

  /**
   * Tag embedded items as bridge-managed so re-sync can replace only our items.
   * Também consolida o crachá do Companion no escopo VÁLIDO do módulo:
   * flags[MODULE_ID].item_id (a doc do Foundry exige escopo de módulo
   * instalado; "companion" não é). Payloads novos já trazem os dois escopos;
   * payloads antigos só trazem flags.companion — copiamos pro escopo válido
   * pra leitura via getFlag nunca depender do escopo inválido.
   */
  #tagItems(items) {
    if (!Array.isArray(items)) return items;
    return items.map((item) => {
      const badge = item?.flags?.[MODULE_ID]?.item_id ?? item?.flags?.companion?.item_id ?? null;
      return foundry.utils.mergeObject(
        item,
        { flags: { [MODULE_ID]: { synced: true, item_id: badge } } },
        { inplace: false }
      );
    });
  }

  // TOKEN DE ORIGEM (anti-eco): toda operação de documento disparada pelo
  // bridge carrega { companionBridge: true } nas options. Os hooks da mão de
  // volta (equip-sync.js) IGNORAM operações com essa marca — mudança que veio
  // DO Companion nunca é reenviada PRO Companion.
  async #createActor(payload) {
    if (!payload || typeof payload !== "object") throw new Error("missing actor payload");
    // IDEMPOTENTE: se já existe um actor com a mesma identidade do Companion,
    // é o MESMO — um create anterior que o Foundry concluiu mas cuja resposta
    // estourou o tempo da ponte (o Companion não gravou o id e mandou criar de
    // novo). Atualiza esse em vez de criar um segundo.
    const marca = payload.flags?.[MODULE_ID]?.companion_actor_id;
    if (marca) {
      const existente = game.actors.find((a) => a.getFlag(MODULE_ID, "companion_actor_id") === marca);
      if (existente) {
        this.log(`actor.create: "${existente.name}" já existe (${existente.id}) — atualizando em vez de duplicar`);
        const { type, ...semTipo } = payload;
        return this.#updateActor(existente.id, semTipo);
      }
    }
    const data = foundry.utils.deepClone(payload);
    if (Array.isArray(data.items)) data.items = await this.#prepareItems(data.items);
    const actor = await Actor.implementation.create(data, { keepId: false, companionBridge: true });
    if (!actor) throw new Error("actor creation returned no document");
    return { actor_id: actor.id };
  }

  async #updateActor(actorId, payload) {
    if (!actorId) throw new Error("missing actor_id");
    const actor = game.actors.get(actorId);
    if (!actor) throw new Error(`actor not found: ${actorId}`);
    // Nenhuma ficha sai para o Companion enquanto os itens são trocados: sairia
    // a do meio da troca (itens velhos já apagados, novos ainda não criados).
    // Ao soltar, sai uma, com o estado final.
    segurarFicha(actor.id);
    try {
      return await this.#updateActorSegurado(actor, payload);
    } finally {
      soltarFicha(actor.id);
    }
  }

  async #updateActorSegurado(actor, payload) {
    // LOTE 08: as SAÍDAS (itens que deixaram este personagem no Companion —
    // descartados, consumidos, trocados) vêm nas flags do envio. O módulo 1.7
    // as grava como flag do ator e segue; aqui são lidas e não vão ao ator.
    // v1.9.0: as MOEDAS também (moedas-sync.js) — o 1.8.0 só as gravava como
    // flag, sem aplicar.
    const { items, flags: flagsDoEnvio, ...actorData } = payload ?? {};
    const nossas = flagsDoEnvio?.[MODULE_ID] ?? {};
    const saidas = new Set(Array.isArray(nossas.saidas) ? nossas.saidas.filter((x) => typeof x === "string") : []);
    const { saidas: _saidas, moedas: moedasDoEnvio, ...outrasNossas } = nossas;
    const outrasFlags = { ...(flagsDoEnvio ?? {}) };
    delete outrasFlags[MODULE_ID];
    if (Object.keys(outrasNossas).length) outrasFlags[MODULE_ID] = outrasNossas;
    if (Object.keys(outrasFlags).length) actorData.flags = outrasFlags;
    if (Object.keys(actorData).length) await actor.update(actorData, { companionBridge: true });

    // A decisão das moedas volta na resposta (`data.moedas`) para a edge
    // registrar: aplicadas, iguais, envio velho ou "o Foundry vence".
    const moedas = moedasDoEnvio !== undefined ? await aplicarMoedasDoCompanion(actor, moedasDoEnvio) : undefined;
    const resposta = moedas ? { actor_id: actor.id, data: { moedas } } : { actor_id: actor.id };

    if (!Array.isArray(items)) return resposta;

    /*
     * O PLANO (plano-inventario.js, com as regras e os testes): o que o ator
     * já tem é ATUALIZADO NO LUGAR — equipado, a diferença de quantidade que o
     * Companion mudou e, na cópia deste módulo, nome e imagem. Até a v1.7 as
     * cópias eram apagadas e recriadas a cada envio, e a sintonia, as cargas e
     * os usos feitos aqui sumiam. Nativo só sai quando o Companion diz que o
     * item saiu do personagem.
     * v1.26.0: a sintonia PEDIDA no Companion e os efeitos que o Mestre
     * escreveu lá entram no plano, por versão (docs/SINTONIA.md).
     */
    const existentes = actor.items.map((i) => ({
      id: i.id,
      cracha: getCompanionItemId(i),
      synced: !!i.getFlag(MODULE_ID, "synced"),
      sincronizavel: isSyncableItem(i),
      temEquipado: "equipped" in (i.system ?? {}),
      equipado: i.system?.equipped,
      temQuantidade: "quantity" in (i.system ?? {}),
      quantidade: i.system?.quantity,
      ajusteAplicado: i.getFlag(MODULE_ID, "ajuste_aplicado"),
      // O nome GUARDADO: no item não identificado, `i.name` é a fachada (o
      // dnd5e troca no preparo) e o plano renomearia a cada envio.
      nome: i._source?.name ?? i.name,
      img: i.img,
      temIdentificacao: "identified" in (i.system ?? {}),
      identificado: i.system?.identified !== false,
      identificacaoAplicada: i.getFlag(MODULE_ID, "identificacao_aplicada"),
      // SINTONIA e EFEITOS DO MESTRE (1.26.0)
      temSintonia: "attuned" in (i.system ?? {}),
      sintonizado: i.system?.attuned === true,
      sintoniaAplicada: i.getFlag(MODULE_ID, "sintonia_aplicada"),
      exigeSintonia: i.system?.attunement,
      raridade: i.system?.rarity,
      // As propriedades GUARDADAS (no item preparado é um Set).
      propriedades: Array.from(i._source?.system?.properties ?? i.system?.properties ?? []),
      compendio: !!i.getFlag(MODULE_ID, "compendio"),
      // O "+N" mágico GUARDADO (o Companion manda `system.magicalBonus`, 1 a 5).
      bonusMagico: i._source?.system?.magicalBonus ?? i.system?.magicalBonus,
      efeitosAplicada: i.getFlag(MODULE_ID, "efeitos_aplicada"),
      efeitos: efeitosDoItem(i).map((ef) => ({
        id: ef.id,
        doCompanion: ef.flags?.[MODULE_ID]?.do_companion === true,
        transfer: ef.transfer !== false,
      })),
    }));
    const recebidos = items.map((item) => {
      const nossa = item?.flags?.[MODULE_ID] ?? {};
      return {
        cracha: nossa.item_id ?? item?.flags?.companion?.item_id ?? null,
        equipado: item?.system?.equipped,
        quantidade: item?.system?.quantity,
        ajuste: typeof nossa.ajuste_total === "number" ? nossa.ajuste_total : undefined,
        nome: item?.name,
        img: item?.img,
        identificacao: nossa.identificacao && typeof nossa.identificacao === "object" ? nossa.identificacao : undefined,
        fachada: item?.system?.unidentified && typeof item.system.unidentified === "object" ? item.system.unidentified : undefined,
        sintonia: nossa.sintonia && typeof nossa.sintonia === "object" ? nossa.sintonia : undefined,
        efeitos: temEfeitosDoMestre(item) ? nossa.efeitos : undefined,
        efeitosNovos: Array.isArray(item?.effects) ? item.effects : undefined,
        exigeSintonia: typeof item?.system?.attunement === "string" ? item.system.attunement : undefined,
        raridade: typeof item?.system?.rarity === "string" ? item.system.rarity : undefined,
        mgc: Array.isArray(item?.system?.properties) && item.system.properties.includes("mgc"),
        bonusMagico: Number.isFinite(item?.system?.magicalBonus) ? item.system.magicalBonus : undefined,
        dados: item,
      };
    });
    // O limite de sintonia do ator (dnd5e 5.3.3: `attributes.attunement.max`,
    // 3 de início). O sistema só conta; quem barra é o plano.
    const limiteDoAtor = actor.system?.attributes?.attunement?.max;
    const limite = Number.isFinite(limiteDoAtor) ? limiteDoAtor : LIMITE_DE_SINTONIA;
    const plano = planejarInventario({
      existentes,
      recebidos,
      saidas,
      apagadosHaPouco: crachasApagadosHaPouco(actor.id),
      limite,
    });

    // Prepara ANTES de mexer no ator: a resolução pelo compêndio (índice de
    // todos os packs na primeira vez, um documento por item) é a parte lenta.
    // O item novo nasce com a quantidade do Companion e marca o ajuste que já
    // está nela.
    const paraCriar = plano.criar.map((r) => {
      const dados = foundry.utils.deepClone(r.dados);
      if (Number.isFinite(r.ajuste)) foundry.utils.setProperty(dados, `flags.${MODULE_ID}.ajuste_aplicado`, r.ajuste);
      if (Number.isFinite(r.identificacao?.versao)) {
        foundry.utils.setProperty(dados, `flags.${MODULE_ID}.identificacao_aplicada`, r.identificacao.versao);
      }
      // SINTONIA (1.26.0): o item novo nasce com a decisão do plano (o pedido
      // do jogador, ou não sintonizado se o limite barrou) e marca a versão
      // que já está nele, para o próximo envio não reaplicar.
      if (typeof r.sintonizar === "boolean") foundry.utils.setProperty(dados, "system.attuned", r.sintonizar);
      if (Number.isInteger(r.sintonia?.versao) && r.sintonia.versao >= 0) {
        foundry.utils.setProperty(dados, `flags.${MODULE_ID}.sintonia_aplicada`, r.sintonia.versao);
      }
      if (Number.isInteger(r.efeitos?.versao)) {
        foundry.utils.setProperty(dados, `flags.${MODULE_ID}.efeitos_aplicada`, r.efeitos.versao);
      }
      return dados;
    });
    const preparados = paraCriar.length ? await this.#prepareItems(paraCriar) : [];

    if (plano.apagar.length) {
      await actor.deleteEmbeddedDocuments("Item", plano.apagar, { companionBridge: true });
    }
    // EFEITOS DO MESTRE (1.26.0): a troca dos efeitos do item que já existe,
    // ANTES de gravar a versão aplicada. Se a troca falha, a versão não é
    // gravada naquele item e o próximo envio tenta de novo.
    // `item.deleteEmbeddedDocuments`/`createEmbeddedDocuments("ActiveEffect")`
    // no item embutido do ator: o mesmo caminho de canonico-foundry.js.
    // HIPÓTESE (docs/SINTONIA.md): a opção `companionBridge` chegar aos
    // ganchos de efeito; aqui ninguém depende dela (live-sync.js manda os
    // efeitos do item de qualquer jeito, e a assinatura não repete o envio).
    const comEfeitosTrocados = [];
    for (const m of plano.atualizar) {
      if (!m.efeitos) continue;
      const item = actor.items.get(m._id);
      try {
        if (!item) throw new Error("item sumiu do ator");
        if (m.efeitos.apagar.length) {
          await item.deleteEmbeddedDocuments("ActiveEffect", m.efeitos.apagar, { companionBridge: true });
        }
        if (m.efeitos.criar.length) {
          await item.createEmbeddedDocuments("ActiveEffect", foundry.utils.deepClone(m.efeitos.criar), { companionBridge: true });
        }
        comEfeitosTrocados.push(m._id);
      } catch (err) {
        delete m.efeitosAplicada;
        this.log(`efeitos do Companion em "${item?.name ?? m._id}" não foram trocados: ${err?.message ?? err}`);
        console.error(`${MODULE_ID} | troca de efeitos falhou`, err);
      }
    }
    let atualizados = [];
    const documentos = plano.atualizar.map(paraDocumento).filter((d) => Object.keys(d).length > 1);
    if (documentos.length) {
      atualizados = await actor.updateEmbeddedDocuments("Item", documentos, { companionBridge: true });
    }
    if (comEfeitosTrocados.length) {
      // Os efeitos novos voltam ao Companion (item.effects), como os dos criados.
      const trocados = comEfeitosTrocados.map((id) => actor.items.get(id)).filter(Boolean);
      void reportItemEffects(actor, trocados);
    }
    let criados = [];
    if (preparados.length) {
      criados = await actor.createEmbeddedDocuments("Item", preparados, { companionBridge: true });
      // IMPL-47: os efeitos dos itens recém-criados voltam ao Companion. Sem
      // await — a resposta do actor.update não espera pela volta.
      //
      // Só de item resolvido pelo compêndio (ou que tenha efeito): a CASCA
      // (sem match) nasce sem efeito porque o módulo não achou o item, não
      // porque o item não tenha bônus — mandar o `[]` dela apagava no
      // Companion o bônus que veio do espelho do compêndio. Efeito mexido
      // depois, no Foundry, volta pelo live-sync normalmente.
      const comEfeitoConhecido = criados.filter(
        (i) => i.getFlag(MODULE_ID, "compendio") || (i.effects?.size ?? 0) > 0,
      );
      void reportCreatedEffects(actor, comEfeitoConhecido);
    }
    // A quantidade que o Foundry ficou (depois da diferença) e a sintonia dos
    // itens tocados voltam ao Companion: ele passa a mostrar o número daqui.
    // SINTONIA (1.26.0): o item sintonizado (ou barrado) a pedido do Companion
    // está em `atualizados`/`criados`: a volta leva o `attuned` REAL.
    agendarEstado(actor, [...atualizados, ...criados]);
    // O limite barrou algum pedido: o GM fica sabendo; o Companion se corrige
    // pela volta (attuned: false).
    const barrados = [
      ...plano.atualizar.filter((m) => m.sintoniaBarrada).map((m) => actor.items.get(m._id)?.name),
      ...plano.criar.filter((r) => r.sintoniaBarrada).map((r) => r.nome),
    ];
    for (const nome of barrados) {
      const frase = fraseDoLimiteDeSintonia(actor.name, limite, nome);
      this.log(frase);
      ui.notifications?.warn(frase);
    }
    this.log(
      `inventário: ${criados.length} criado(s), ${atualizados.length} atualizado(s) no lugar, ${plano.apagar.length} apagado(s)`
    );
    return resposta;
  }

  async #deleteActor(actorId) {
    if (!actorId) throw new Error("missing actor_id");
    const actor = game.actors.get(actorId);
    if (!actor) throw new Error(`actor not found: ${actorId}`);
    await actor.delete({ companionBridge: true });
    return { actor_id: actorId };
  }
}

/** O item traz os bônus que o MESTRE escreveu no Companion (`flags.efeitos.versao` ≥ 1)? */
function temEfeitosDoMestre(item) {
  const versao = item?.flags?.[MODULE_ID]?.efeitos?.versao;
  return Number.isInteger(versao) && versao >= 1;
}

/** Os ActiveEffects de um item, em lista (`item.effects` é uma Collection, que é um Map). */
function efeitosDoItem(item) {
  const efeitos = item?.effects;
  if (!efeitos) return [];
  return typeof efeitos.values === "function" ? [...efeitos.values()] : Array.from(efeitos);
}

/** Mudança do plano → atualização de documento do Foundry. */
function paraDocumento(m) {
  const doc = { _id: m._id };
  if (m.equipado !== undefined) doc["system.equipped"] = m.equipado;
  if (m.quantidade !== undefined) doc["system.quantity"] = m.quantidade;
  if (m.ajusteAplicado !== undefined) doc[`flags.${MODULE_ID}.ajuste_aplicado`] = m.ajusteAplicado;
  if (m.nome !== undefined) doc.name = m.nome;
  if (m.img !== undefined) doc.img = m.img;
  if (m.identificado !== undefined) doc["system.identified"] = m.identificado;
  if (typeof m.fachada?.name === "string") doc["system.unidentified.name"] = m.fachada.name;
  if (typeof m.fachada?.description === "string") doc["system.unidentified.description"] = m.fachada.description;
  if (m.identificacaoAplicada !== undefined) doc[`flags.${MODULE_ID}.identificacao_aplicada`] = m.identificacaoAplicada;
  // SINTONIA e EFEITOS DO MESTRE (1.26.0)
  if (m.sintonizado !== undefined) doc["system.attuned"] = m.sintonizado;
  if (m.sintoniaAplicada !== undefined) doc[`flags.${MODULE_ID}.sintonia_aplicada`] = m.sintoniaAplicada;
  if (m.exigeSintonia !== undefined) doc["system.attunement"] = m.exigeSintonia;
  if (m.raridade !== undefined) doc["system.rarity"] = m.raridade;
  if (m.propriedades !== undefined) doc["system.properties"] = m.propriedades;
  if (m.bonusMagico !== undefined) doc["system.magicalBonus"] = m.bonusMagico;
  if (m.efeitosAplicada !== undefined) doc[`flags.${MODULE_ID}.efeitos_aplicada`] = m.efeitosAplicada;
  return doc;
}
