/**
 * O arquivo do personagem (v1.27.0): as regras de arquivo-de-ator.js, sem
 * Foundry. O caminho pelo WebSocket está em bridge-client.test.js.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// settings.js carrega a janela de status, que pede a classe do Foundry.
globalThis.foundry = { applications: { api: { ApplicationV2: class {} } } };
globalThis.game = { settings: { get: () => undefined } };
const { prepararFicha, acharJaImportado, MARCA } = await import("../scripts/arquivo-de-ator.js");
const MODULE_ID = "companion-foundry-bridge";

const fichaDoGuldrum = () => ({
  _id: "R22phpclVb3G5geG",
  name: "Guldrum",
  type: "character",
  folder: "pastaPCs00000000",
  sort: 300,
  ownership: { default: 0, jogador1: 3 },
  system: { currency: { pp: 0, gp: 12, ep: 0, sp: 3, cp: 7 }, details: { level: 5 } },
  items: [{ _id: "machado000000000", name: "Battleaxe", type: "weapon", flags: { [MODULE_ID]: { item_id: "c1" } } }],
  effects: [{ _id: "efeito0000000000", name: "Bênção" }],
  flags: { [MODULE_ID]: { moedas_sync: { pp: 0, gp: 12, ep: 0, sp: 3, cp: 7, versao: 4 } }, outro: { x: 1 } },
});

test("a ficha volta inteira: id, itens, efeitos, posse, pasta e sort", () => {
  const ficha = fichaDoGuldrum();
  const { dados, temFicha } = prepararFicha({ ficha, nome: "Guldrum", arquivamentoId: "arq1", moedas: null, pastaExiste: () => true });
  assert.equal(temFicha, true);
  assert.equal(dados._id, "R22phpclVb3G5geG");
  assert.equal(dados.folder, "pastaPCs00000000");
  assert.equal(dados.sort, 300);
  assert.deepEqual(dados.ownership, { default: 0, jogador1: 3 });
  assert.deepEqual(dados.items, ficha.items);
  assert.deepEqual(dados.effects, ficha.effects);
  assert.deepEqual(dados.flags.outro, { x: 1 });
  assert.equal(dados.flags[MODULE_ID][MARCA], "arq1");
  assert.deepEqual(dados.system.currency, ficha.system.currency, "sem carteira, as moedas da ficha ficam");
  assert.deepEqual(ficha, fichaDoGuldrum(), "a ficha recebida não muda");
});

test("as moedas de AGORA entram, com a versão da carteira", () => {
  const { dados } = prepararFicha({
    ficha: fichaDoGuldrum(),
    arquivamentoId: "arq1",
    moedas: { pp: 1, gp: 250, ep: 0, sp: 0, cp: 9, versao: 11 },
    pastaExiste: () => true,
  });
  assert.deepEqual(dados.system.currency, { pp: 1, gp: 250, ep: 0, sp: 0, cp: 9 });
  assert.deepEqual(dados.flags[MODULE_ID].moedas_sync, { pp: 1, gp: 250, ep: 0, sp: 0, cp: 9, versao: 11 });
  assert.equal(dados.system.details.level, 5, "o resto do system fica");
});

test("moedas fora do formato não mexem em nada", () => {
  for (const moedas of [{ pp: 1, gp: -2, ep: 0, sp: 0, cp: 0, versao: 3 }, { pp: 1, gp: 2, ep: 0, sp: 0, cp: 0 }, { gp: 5, versao: 2 }]) {
    const { dados } = prepararFicha({ ficha: fichaDoGuldrum(), moedas, pastaExiste: () => true });
    assert.deepEqual(dados.system.currency, fichaDoGuldrum().system.currency);
    assert.deepEqual(dados.flags[MODULE_ID].moedas_sync, fichaDoGuldrum().flags[MODULE_ID].moedas_sync);
  }
});

test("a pasta que sumiu do mundo: o ator volta na raiz", () => {
  const { dados } = prepararFicha({ ficha: fichaDoGuldrum(), pastaExiste: () => false });
  assert.equal(dados.folder, null);
});

test("sem ficha: um ator mínimo com o nome do personagem", () => {
  const { dados, temFicha } = prepararFicha({ ficha: null, nome: "  Rapha ", arquivamentoId: "arq2", moedas: { pp: 0, gp: 3, ep: 0, sp: 0, cp: 0, versao: 1 } });
  assert.equal(temFicha, false);
  assert.equal(dados._id, undefined);
  assert.equal(dados.name, "Rapha");
  assert.equal(dados.type, "character");
  assert.equal(dados.flags[MODULE_ID][MARCA], "arq2");
  assert.equal(dados.system.currency.gp, 3);
  assert.equal(prepararFicha({ ficha: null, nome: "" }).dados.name, "Personagem");
});

test("o importar de antes é achado pelo id da ficha ou pela marca do arquivamento", () => {
  const ator = (id, marca) => ({ id, getFlag: (s, k) => (s === MODULE_ID && k === MARCA ? marca : undefined) });
  const mundo = new Map([["a", ator("a", null)], ["R22phpclVb3G5geG", ator("R22phpclVb3G5geG", null)], ["c", ator("c", "arq9")]]);
  assert.equal(acharJaImportado(mundo, { id: "R22phpclVb3G5geG" })?.id, "R22phpclVb3G5geG");
  assert.equal(acharJaImportado(mundo, { id: null, arquivamentoId: "arq9" })?.id, "c");
  assert.equal(acharJaImportado(mundo, { id: "outro", arquivamentoId: "arq1" }), null);
  assert.equal(acharJaImportado([ator("x", "arq1")], { arquivamentoId: "arq1" })?.id, "x", "também numa lista");
});
