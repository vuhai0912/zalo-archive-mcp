import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { API } from "zca-js";
import { installForwardToManyApi, type CustomApiArgs, type ForwardManyRequest } from "./zca-forward-to-many-api.js";

type Sent = { url: string; params: Record<string, unknown> };

/** Instance zca-js giả: ghi lại từng yêu cầu HTTP (params để nguyên, không mã hóa), Zalo nhận mọi nơi */
function fakeApi() {
  const sent: Sent[] = [];
  const api: Record<string, unknown> = { zpwServiceMap: { file: ["https://file.example.com"] } };
  api.custom = (name: string, fn: (args: CustomApiArgs<unknown>) => Promise<unknown>) => {
    const utils: CustomApiArgs<unknown>["utils"] = {
      encodeAES: (data) => data,
      makeURL: (base) => base,
      request: async (url, init) => {
        sent.push({ url, params: JSON.parse((init!.body as URLSearchParams).get("params")!) as Record<string, unknown> });
        return new Response();
      },
      resolve: async () => {
        const p = sent.at(-1)!.params;
        const targets = (p.toIds ?? p.grids) as Array<{ clientId: string }>;
        return { success: targets.map((t, i) => ({ clientId: t.clientId, msgId: 900 + i })), fail: [] };
      },
    };
    api[name] = (props: unknown) => fn({ ctx: { imei: "may-1" }, utils, props });
  };
  return { sent, forwardMany: installForwardToManyApi(api as unknown as API) };
}

const styled: Omit<ForwardManyRequest, "threadType" | "threadIds"> = {
  msgType: "1",
  msgInfo: { message: "Dê con kêu be be", rtfProps: '{"styles":[{"start":0,"len":6,"st":"b"}],"ver":0}', reference: '{"type":3,"data":"{}"}' },
  decorLog: { fw: { fwLvl: 1 } },
};

describe("lệnh chuyển tiếp nhiều nơi của Zalo", () => {
  it("tới nhiều người: một yêu cầu, mỗi nơi một mã phía máy; nội dung và decorLog là chuỗi JSON", async () => {
    const { sent, forwardMany } = fakeApi();
    const results = await forwardMany({ ...styled, threadType: "user", threadIds: ["u-lan", "u-binh"] });
    assert.equal(sent.length, 1);
    const { url, params } = sent[0]!;
    assert.equal(url, "https://file.example.com/api/message/mforward");
    const toIds = params.toIds as Array<{ toUid: string; clientId: string }>;
    assert.deepEqual(toIds.map((t) => t.toUid), ["u-lan", "u-binh"]);
    assert.notEqual(toIds[0]!.clientId, toIds[1]!.clientId);
    assert.deepEqual([params.msgType, params.totalIds, params.imei], ["1", 2, "may-1"]);
    assert.deepEqual(JSON.parse(params.msgInfo as string), styled.msgInfo);
    assert.deepEqual(JSON.parse(params.decorLog as string), styled.decorLog);
    assert.deepEqual([...results], [["u-lan", { ok: true, msgId: "900" }], ["u-binh", { ok: true, msgId: "901" }]]);
  });

  it("tới nhóm: đường riêng của nhóm, cùng nội dung và decorLog", async () => {
    const { sent, forwardMany } = fakeApi();
    await forwardMany({ ...styled, threadType: "group", threadIds: ["g-1"] });
    const { url, params } = sent[0]!;
    assert.equal(url, "https://file.example.com/api/group/mforward");
    assert.deepEqual((params.grids as Array<{ grid: string }>).map((g) => g.grid), ["g-1"]);
    assert.deepEqual(JSON.parse(params.msgInfo as string), styled.msgInfo);
    assert.deepEqual(JSON.parse(params.decorLog as string), styled.decorLog);
  });

  it("chữ trơn không có decorLog: gửi chuỗi \"null\" như Zalo Web", async () => {
    const { sent, forwardMany } = fakeApi();
    await forwardMany({ threadType: "user", threadIds: ["u-lan"], msgType: "1", msgInfo: { message: "Dê con kêu be be" } });
    assert.equal(sent[0]!.params.decorLog, "null");
  });
});
