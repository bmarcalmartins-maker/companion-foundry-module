import { MODULE_ID } from "./settings.js";
import { MOEDAS, moedasValidas } from "./moedas.js";

/**
 * O ARQUIVO DO PERSONAGEM (v1.27.0, FILA AI do Companion, 12/12).
 *
 * "Excluir" um personagem no Companion é ARQUIVAR. O ator dele sai do mundo,
 * mas antes o Companion guarda a ficha INTEIRA (`actor.exportar`: o
 * `toObject()`, com os itens, as magias, os efeitos, a pasta e a posse). Ao
 * restaurar, a ficha volta (`actor.importar`) "igual era": com o MESMO id (os
 * tokens das cenas que apontavam para ele voltam a achá-lo) e com as moedas e
 * a versão da carteira de AGORA. Depois a ponte religa o ator ao personagem, e
 * o envio normal do Companion leva o inventário de agora.
 *
 * Sem a ficha (o ator já não existia quando o personagem foi arquivado), volta
 * um ator mínimo com o nome do personagem, e o envio leva o inventário.
 *
 * As regras (prepararFicha, acharJaImportado) não falam com o Foundry: o teste
 * está em test/arquivo-de-ator.test.js; o caminho pelo WebSocket, em
 * test/bridge-client.test.js.
 */

/** A marca que o ator importado leva: o id do arquivamento no Companion. */
export const MARCA = "restaurado_de";

/**
 * A ficha pronta para criar o ator. Não muda a que recebeu.
 *   ficha            o `toObject()` guardado no arquivar (ou null)
 *   nome             o nome do personagem no Companion (para o ator mínimo)
 *   arquivamentoId   o id do arquivamento (a marca)
 *   moedas           { pp, gp, ep, sp, cp, versao } da carteira de agora (ou null)
 *   pastaExiste      (id) => boolean: a pasta da ficha ainda está no mundo?
 */
export function prepararFicha({ ficha, nome, arquivamentoId, moedas, pastaExiste }) {
  const temFicha = !!ficha && typeof ficha === "object" && !Array.isArray(ficha);
  const dados = temFicha
    ? structuredClone(ficha)
    : { name: typeof nome === "string" && nome.trim() ? nome.trim() : "Personagem", type: "character" };
  if (!dados.type) dados.type = "character";
  if (!dados.name) dados.name = typeof nome === "string" && nome.trim() ? nome.trim() : "Personagem";
  // A pasta apagada no meio tempo: o ator volta na raiz em vez de falhar.
  if (dados.folder && !(pastaExiste?.(dados.folder) ?? false)) dados.folder = null;
  dados.flags ??= {};
  dados.flags[MODULE_ID] = { ...(dados.flags[MODULE_ID] ?? {}) };
  if (arquivamentoId) dados.flags[MODULE_ID][MARCA] = String(arquivamentoId);
  // As moedas de AGORA, com a versão da carteira: o envio seguinte do
  // Companion acha o acordo em dia (moedas.js, "antigo"/"igual") e o Foundry
  // não "vence" com o ouro de quando o personagem foi arquivado.
  const m = moedasValidas(moedas);
  if (m && Number.isInteger(moedas?.versao) && moedas.versao >= 0) {
    dados.system = { ...(dados.system ?? {}) };
    dados.system.currency = { ...(dados.system.currency ?? {}) };
    for (const k of MOEDAS) dados.system.currency[k] = m[k];
    dados.flags[MODULE_ID].moedas_sync = { ...m, versao: moedas.versao };
  }
  return { dados, temFicha };
}

/**
 * O ator que um importar anterior já criou (a resposta dele pode ter estourado
 * o tempo da ponte, e a edge pede de novo): o do mesmo id da ficha, ou o que
 * leva a marca deste arquivamento. `atores` é a lista do mundo.
 */
export function acharJaImportado(atores, { id, arquivamentoId }) {
  // A coleção do Foundry é um Map: os valores, não os pares.
  const lista = typeof atores?.values === "function" ? [...atores.values()] : Array.from(atores ?? []);
  if (id) {
    const mesmo = lista.find((a) => a?.id === id);
    if (mesmo) return mesmo;
  }
  if (arquivamentoId) {
    return lista.find((a) => a?.getFlag?.(MODULE_ID, MARCA) === String(arquivamentoId)) ?? null;
  }
  return null;
}

/** `actor.exportar`: a ficha inteira do ator, para o Companion guardar. */
export function exportarAtor(actorId) {
  if (!actorId) throw new Error("missing actor_id");
  const actor = game.actors.get(actorId);
  if (!actor) throw new Error(`actor not found: ${actorId}`);
  return { actor_id: actor.id, data: { ficha: actor.toObject() } };
}

/**
 * `actor.importar`: o ator volta da ficha guardada. Payload:
 * `{ ficha, nome, arquivamento_id, moedas }`. Responde
 * `{ actor_id, data: { criado, com_ficha } }`.
 */
export async function importarAtor(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const ficha = p.ficha && typeof p.ficha === "object" ? p.ficha : null;
  const ja = acharJaImportado(game.actors, { id: ficha?._id ?? null, arquivamentoId: p.arquivamento_id ?? null });
  if (ja) return { actor_id: ja.id, data: { criado: false, com_ficha: !!ficha } };

  const { dados, temFicha } = prepararFicha({
    ficha,
    nome: p.nome,
    arquivamentoId: p.arquivamento_id,
    moedas: p.moedas,
    pastaExiste: (id) => !!game.folders?.get?.(id),
  });
  // companionBridge: os ganchos da volta (equip-sync, moedas-sync) ignoram a
  // criação; o ator ainda não está ligado ao personagem no Companion.
  const actor = await Actor.implementation.create(dados, {
    keepId: temFicha && !!dados._id,
    keepEmbeddedIds: true,
    companionBridge: true,
  });
  if (!actor) throw new Error("actor creation returned no document");
  return { actor_id: actor.id, data: { criado: true, com_ficha: temFicha } };
}
