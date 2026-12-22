// Recently signed clients stay off leads unless the summary names a different accident.
// Older clients still use the broader accident check, so a possible new lead is posted.
//   node test-new-accident.mjs

import assert from "node:assert/strict";
import { grab } from "./test-harness.mjs";

const harness = [
  grab("looksLikePersonalInjury"),
  grab("looksLikeNewOrAdditionalAccident"),
  grab("looksLikeClearlyNewAccident"),
  `export { looksLikePersonalInjury, looksLikeNewOrAdditionalAccident, looksLikeClearlyNewAccident };`,
].join("\n\n");

const mod = await import("data:text/javascript," + encodeURIComponent(harness));

const CENTENO = `Adrián, asistente de la oficina, llamó para presentarse como la persona que ayudará con el caso de María Teresa Centeno y hablar sobre una carta de Progressive que indicaba que ella no quería continuar con el reclamo. El accidente ocurrió el 23 de noviembre. María Teresa viajaba en el asiento trasero. Roberto le había dicho que se olvidara del choque y del seguro.`;

assert.equal(mod.looksLikePersonalInjury(CENTENO), true);
assert.equal(mod.looksLikeNewOrAdditionalAccident(CENTENO), true, "an older client retelling a crash still looks like a possible lead");
assert.equal(mod.looksLikeClearlyNewAccident(CENTENO), false, "retelling the case accident is not clearly a new accident");
assert.equal(mod.looksLikeClearlyNewAccident("Caller was in another car accident yesterday, separate from the case the firm is already handling."), true);
assert.equal(mod.looksLikeClearlyNewAccident("Tuve otro accidente anoche y quiero que lo revisen."), true);
assert.equal(mod.looksLikeClearlyNewAccident("Caller was in a new crash last night and wants a consultation."), true);
assert.equal(mod.looksLikeClearlyNewAccident("Client called about her settlement and the chiropractor letter."), false);
assert.equal(mod.looksLikeClearlyNewAccident(""), false);

console.log("PASS  new-accident guard");
