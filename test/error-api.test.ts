import assert from "node:assert/strict";
import { test } from "node:test";
import { MinikubeError, isMinikubeError } from "../src/errors.js";
import { isMinikubeError as fromRoot } from "../src/index.js";

test("MinikubeError matches by class and code", () => {
  assert.equal(fromRoot, isMinikubeError);
  const error: unknown = new MinikubeError("MK_INTERRUPTED", "Stopped");
  assert.equal(isMinikubeError(error, "MK_USAGE"), false);
  assert.equal(isMinikubeError(error, "MK_USAGE", "MK_INTERRUPTED"), true);
  assert.ok(isMinikubeError(error, "MK_INTERRUPTED"));
  const actual: "MK_INTERRUPTED" = error.code;
  assert.equal(actual, "MK_INTERRUPTED");
  assert.ok(isMinikubeError(error));
  assert.equal(isMinikubeError({ code: "MK_INTERRUPTED" }), false);
  assert.equal(isMinikubeError(null), false);
});
