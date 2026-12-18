// Deterministic guards for outbound exclude / voicemail handling.
//   node test-outbound-exclude.mjs

import assert from "node:assert/strict";
import { grab } from "./test-harness.mjs";

const harness = [
  grab("looksLikeOutboundVoicemail"),
  grab("shouldIgnoreOutboundExclude"),
  `export { looksLikeOutboundVoicemail, shouldIgnoreOutboundExclude };`,
].join("\n\n");

const mod = await import("data:text/javascript," + encodeURIComponent(harness));

assert.equal(
  mod.looksLikeOutboundVoicemail(
    "Your call has been forwarded to voice mail. The person you're trying to reach is not available. At the tone, please record your message.",
  ),
  true,
);
assert.equal(
  mod.looksLikeOutboundVoicemail(
    "Jackie, a legal assistant with Ronald Steens Law, called back and asked the recipient to call if they have a case.",
  ),
  false,
);
assert.equal(mod.looksLikeOutboundVoicemail("This call had no actionable details to summarize."), false);
assert.equal(mod.looksLikeOutboundVoicemail(""), false);

assert.equal(mod.shouldIgnoreOutboundExclude("other_law_office"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("spam"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("wrong_number"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("vendor"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("employment"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("existing_client"), true);
assert.equal(mod.shouldIgnoreOutboundExclude("insurance"), false);
assert.equal(mod.shouldIgnoreOutboundExclude("non_pi"), false);
assert.equal(mod.shouldIgnoreOutboundExclude(null), false);

console.log("PASS  outbound exclude / voicemail guards");
