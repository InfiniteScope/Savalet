import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ApiError } from "./client/lib/api.ts";
import {
  directoryWarning, modelDiagnostic, modelError, providerLabel, providers, serviceSelection,
} from "./client/lib/model-services.ts";

test("English model settings translate presets without renaming saved providers or changing selection", () => {
  for (const provider of providers) {
    const { provider_name: name, base_url, protocol } = provider;
    assert.doesNotMatch(providerLabel(name, true), /\p{Script=Han}/u);
    assert.equal(providerLabel(name, false), name);
    for (const kind of provider.kinds) assert.equal(serviceSelection(kind, base_url, protocol), name);
  }
  assert.equal(providerLabel("本地哈希向量", true), "Local hashing");
  assert.equal(providerLabel("自选模型", true), "自选模型");
});

test("English model directory warnings distinguish partial results, permission errors, timeouts and HTTP failures", () => {
  for (const [warning, hint] of [
    ["已显示部分目录，也可以手动填写模型 ID。", /partial/],
    ["无法读取目录，请检查密钥和模型访问权限。", /permissions/],
    ["读取目录超时，请重试或输入模型 ID。", /timed out/],
    ["服务商未返回目录（HTTP 503），可手动填写模型 ID。", /HTTP 503/],
    ["读取目录失败，请检查服务地址和密钥，或手动填写模型 ID。", /API key/],
  ] as const) {
    assert.match(directoryWarning(warning, true), hint);
    assert.equal(directoryWarning(warning, false), warning);
  }
});

test("English diagnostics give recovery steps for connection failures and preserve unknown error codes", () => {
  const failure = { error_code: "API_KEY_REQUIRED", error_message: "远程重排接口需要填写 API Key" };
  assert.equal(modelDiagnostic(false, failure), failure.error_message);
  assert.match(modelDiagnostic(true, failure), /Enter an API key/);
  assert.equal(modelDiagnostic(true, { error_message: "Model is offline" }), "Model is offline");
  const changed = new ApiError(400, "API_KEY_REQUIRED_ON_ORIGIN_CHANGE", "服务地址或协议已更改");
  assert.match(modelError(true, changed, "Failed"), /new service/);
  assert.equal(modelError(false, changed, "失败"), changed.detail);
  assert.equal(modelError(true, new ApiError(503, "TEST_FAILURE", "测试失败"), "Failed"), "Failed (HTTP 503 · TEST_FAILURE)");
});
