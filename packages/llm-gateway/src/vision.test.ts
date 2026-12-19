import { test } from "node:test";
import assert from "node:assert/strict";
import { createSingleTargetGateway } from "./multi-protocol.ts";

const envelope = {stable_prefix:["system"],history:[{role:"user" as const,content:"earlier"},
  {role:"assistant" as const,content:"reply"}],dynamic_suffix:["describe this"]};
const budget = {model_tier:"main" as const,max_input_tokens:4096,max_output_tokens:2048,max_steps:1,timeout_ms:5000};
const image = {mime:"image/png" as const,data:"YXNkZg=="};

for (const protocol of ["openai","anthropic","gemini"] as const) {
  test(protocol + " sends native image only on current user turn and exposes length stops", async () => {
    let body;
    const gateway = createSingleTargetGateway({
      protocol,baseUrl:"https://model.invalid/v1",model:"vision",apiKey:"fixture",
      fetch_impl: async (_url,init) => {
        body = JSON.parse(String(init?.body));
        return Response.json(protocol === "openai" ? {choices:[{message:{content:"ok"},finish_reason:"length"}]}
          : protocol === "anthropic" ? {content:[{type:"text",text:"ok"}],stop_reason:"max_tokens"}
          : {candidates:[{content:{parts:[{text:"ok"}]},finishReason:"MAX_TOKENS"}]});
      },
    });
    const answer = await gateway.generate(envelope,budget,{images:[image]});
    assert.equal(answer.output_truncated,true);
    const turns = body.messages ?? body.contents;
    const current = turns.pop();
    assert.equal(current.role,"user");
    assert.ok(!JSON.stringify(turns).includes(image.data));
    const blocks = current.content ?? current.parts;
    assert.equal(blocks[0].text,"describe this");
    if (protocol === "openai") assert.equal(blocks[1].image_url.url,"data:image/png;base64," + image.data);
    if (protocol === "anthropic") assert.deepEqual(blocks[1].source,{type:"base64",media_type:image.mime,data:image.data});
    if (protocol === "gemini") assert.deepEqual(blocks[1].inlineData,{mimeType:image.mime,data:image.data});
    await gateway.generate(envelope,budget);
    assert.ok(!JSON.stringify(body).includes(image.data));
  });
}

test("OpenAI streaming retains the length finish reason before the usage chunk", async () => {
  const gateway = createSingleTargetGateway({protocol:"openai",baseUrl:"https://model.invalid",model:"sample",
    fetch_impl: async () => new Response([
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"partial"},"finish_reason":"length"}]}',
      'data: {"choices":[],"usage":{"completion_tokens":100}}',
      'data: [DONE]',"",
    ].join("\n\n"), {headers:{"content-type":"text/event-stream"}}),
  });
  const answer = await gateway.generate(envelope,budget,{onDelta:()=>{}});
  assert.equal(answer.output_truncated,true);
  assert.equal(answer.text,"");
});

for (const protocol of ["openai", "anthropic", "gemini"] as const) {
  test(protocol + " preserves an empty length stop even when the provider hides reasoning", async () => {
    const gateway = createSingleTargetGateway({
      protocol, model: "sample", baseUrl: "https://model.invalid", fetch_impl: async () => Response.json(
        protocol === "openai" ? { choices: [{ message: { content: "" }, finish_reason: "length" }] }
          : protocol === "anthropic" ? { content: [], stop_reason: "max_tokens" }
          : { candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }] },
      ),
    });
    const result = await gateway.generate(envelope, budget);
    assert.equal(result.output_truncated, true);
    assert.equal(result.text, "");
  });
}
