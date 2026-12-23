import assert from "node:assert/strict";
import test from "node:test";
import { completionAlert, alertFeedback, testAlertFeedback } from "./client/lib/completion-alert.ts";

test("test results distinguish a system request, visible popup, quiet state and failed delivery", () => {
  assert.match(testAlertFeedback("sent", true, false, true), /已提交给 Windows.*Savalet 浮窗/);
  assert.match(testAlertFeedback("popup", true, true, true), /popup opened/);
  assert.match(testAlertFeedback("quiet", true, false, true), /不接受打扰/);
  assert.match(testAlertFeedback("blocked", true, false, true), /已拦截/);
  assert.match(testAlertFeedback("disabled", true, true, true), /off/);
  assert.match(testAlertFeedback("foreground", true, true, true), /Could not confirm/);
  assert.doesNotMatch(testAlertFeedback("sent", true, true, false), /Windows|popup/);
  assert.match(testAlertFeedback("sent", false, true, false), /browser/);
  assert.equal(alertFeedback("quiet", true, true), "");
});

test("browser alerts include blurred windows, never send chat text and do not need native access", async t => {
  const sent: Array<{ title: string; body: string }> = [];
  let focused = true;
  const doc = { hidden: false, hasFocus: () => focused };
  class Alert {
    static permission = "granted";
    constructor(title: string, options: { body: string }) {
      sent.push({ title, body: options.body });
    }
  }
  const globals = globalThis as Record<string, unknown>;
  const original = ["window", "document", "Notification"].map(key => [key, globals[key]] as const);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });
  Object.assign(globals, { window: globals, document: doc, Notification: Alert });
  assert.equal(await completionAlert(false, true), "foreground");
  focused = false;
  assert.equal(await completionAlert(false, true), "sent");
  doc.hidden = true;
  focused = true;
  assert.equal(await completionAlert(false, false), "sent");
  doc.hidden = false;
  assert.equal(await completionAlert(false, true, "test"), "sent");
  Alert.permission = "denied";
  assert.equal(await completionAlert(false, false, "test"), "blocked");
  delete globals.Notification;
  assert.equal(await completionAlert(false, false, "test"), "unavailable");
  assert.deepEqual(sent, [
    { title: "Savalet", body: "Your reply is ready." },
    { title: "Savalet", body: "回答已完成。" },
    { title: "Savalet", body: "This is a test notification." },
  ]);
});

test("desktop alerts delegate visibility and permission checks to the native host exactly once", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requests: unknown[] = [];
  globalThis.fetch = async (path, init = {}) => {
    requests.push([path, init.method, init.credentials, init.body]);
    if (requests.length === 4) throw new Error("disconnected");
    return Response.json({ delivery: ["foreground", "blocked", "sent"][requests.length - 1] });
  };
  assert.equal(await completionAlert(true, false), "foreground");
  assert.equal(await completionAlert(true, true, "companion"), "blocked");
  assert.equal(await completionAlert(true, false, "test"), "sent");
  assert.equal(await completionAlert(true, true), "unavailable");
  assert.deepEqual(requests, ["attention", "companion-attention", "test-attention", "attention"]
    .map(action => ["/api/admin/desktop/window/" + action, "POST", "same-origin", undefined]));
  assert.match(alertFeedback("blocked", true, true), /system settings/);
  assert.match(alertFeedback("blocked", false, false), /网站权限/);
});
