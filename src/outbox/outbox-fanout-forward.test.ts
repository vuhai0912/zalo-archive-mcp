import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ZaloApiError } from "zca-js";
import { parseEnv } from "../config/env-schema.js";
import { createSilentLogger } from "../shared/logger.js";
import { sampleMessage } from "../storage/archive-store-test-helpers.js";
import { upsertMessage } from "../storage/message-write-store.js";
import { openArchiveDatabase } from "../storage/open-archive-database.js";
import { listOutbox, type OutboxItem } from "../storage/outbox-store.js";
import { getKillSwitch } from "../storage/send-control-store.js";
import { replaceFriendDirectory } from "../storage/thread-directory-store.js";
import type { ForwardManyFn, ForwardManyRequest, ForwardTargetResult } from "../zalo/zca-forward-to-many-api.js";
import { enqueueForward } from "./enqueue-forward-request.js";
import { OutboxSender } from "./outbox-sender-loop.js";

const env = parseEnv({});
const T0 = new Date("2026-03-10T03:00:00.000Z");
const STYLED_TEXT = "Dê trắng gặm lá";
const STYLES = [{ start: 0, len: 8, st: "b,c_db342e" }];
const fetchFailed = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

/**
 * Kho có 2 tin chữ gốc trong hội thoại với Lan; nơi nhận: Lan, Bình (bạn bè), người lạ, nhóm. `answer` quyết định Zalo trả
 * gì cho mỗi lần gọi API chuyển tiếp nhiều nơi (mặc định: mọi nơi thành công).
 */
function setup(answer?: (threadIds: string[], call: number) => Map<string, ForwardTargetResult> | Error) {
  const db = openArchiveDatabase(":memory:");
  replaceFriendDirectory(db, [
    { threadId: "u-lan", name: "Lan" },
    { threadId: "u-binh", name: "Bình" },
  ]);
  upsertMessage(db, sampleMessage({ msgId: "s1", text: "Dê trắng gặm lá", sentAt: "2026-03-09T01:00:00.000Z" }), { source: "live", receivedAt: T0.toISOString() });
  upsertMessage(db, sampleMessage({ msgId: "s2", text: "Dê đen leo dốc", sentAt: "2026-03-09T01:01:00.000Z" }), { source: "live", receivedAt: T0.toISOString() });
  upsertMessage(db, sampleMessage({ msgId: "s3", threadId: "u-la", senderId: "u-la", text: "x" }), { source: "live", receivedAt: T0.toISOString() });
  upsertMessage(db, sampleMessage({ msgId: "s4", threadId: "g-1", threadType: "group", senderId: "u-x", text: "y" }), { source: "live", receivedAt: T0.toISOString() });
  const idOf = (msgId: string) => (db.prepare("SELECT id FROM messages WHERE msg_id = ?").get(msgId) as { id: number }).id;

  const log: string[] = [];
  const requests: ForwardManyRequest[] = [];
  let calls = 0;
  let msg = 0;
  const forwardMany: ForwardManyFn = async (req) => {
    calls++;
    log.push(`chuyển tiếp ${req.threadType} [${req.threadIds.join(",")}]: ${String(req.msgInfo.message)}`);
    requests.push(req);
    const a = answer?.(req.threadIds, calls);
    if (a instanceof Error) throw a;
    return a ?? new Map(req.threadIds.map((id) => [id, { ok: true, msgId: String(++msg + 500) }] as const));
  };
  let clock = T0;
  const sender = new OutboxSender({
    db,
    env,
    log: createSilentLogger(),
    forwardMany,
    sendText: async (threadId, _t, text, _m, _r, styles) => {
      log.push(`tin thường ${threadId}: ${text}${styles.length > 0 ? ` (định dạng ${JSON.stringify(styles)})` : ""}`);
      return { msgId: String(++msg + 900) };
    },
    forwardText: async (threadId) => (log.push(`chuyển tiếp lẻ ${threadId}`), { msgId: String(++msg + 700) }),
    sleep: async () => {},
    isListenerConnected: () => true,
    isReadOnly: () => false,
    now: () => clock,
    random: () => 0,
  });
  const ctx = { db, env, readOnly: false, now: () => clock };
  const forward = (targets: string[], note?: string) =>
    enqueueForward(ctx, { messageIds: [idOf("s1"), idOf("s2")], threadIds: targets, note, createdBy: "mcp" });
  /** Tin gốc có chữ đậm màu đỏ (kèm lời nhắn cũng có chữ đậm nếu cần) */
  const forwardStyled = (targets: string[], note?: string) => {
    const rawJson = JSON.stringify({ content: { title: STYLED_TEXT, action: "rtf", params: JSON.stringify({ styles: STYLES, ver: 0 }) } });
    upsertMessage(db, sampleMessage({ msgId: "1000000000000000001", text: STYLED_TEXT, sentAt: "2026-03-09T01:02:00.000Z", rawJson }), { source: "live", receivedAt: T0.toISOString() });
    return enqueueForward(ctx, { messageIds: [idOf("1000000000000000001")], threadIds: targets, note, noteStyles: note && [{ start: 0, len: 3, st: "b" }], createdBy: "mcp" });
  };
  /** Chạy vòng gửi tới khi hết việc (mỗi lượt cách 3 giây như nhịp tin lẻ) */
  const drain = async (maxTicks = 20) => {
    for (let i = 0; i < maxTicks; i++) {
      await sender.tick();
      clock = new Date(clock.getTime() + 3_000);
    }
  };
  const items = () => listOutbox(db, { limit: 50 }).reverse();
  const statusOf = (threadId: string) => items().filter((i: OutboxItem) => i.threadId === threadId).map((i) => i.status);
  return { db, log, requests, sender, forward, forwardStyled, drain, items, statusOf, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

describe("chuyển tiếp tới nhiều nơi: mỗi phần một lượt, đúng thứ tự", () => {
  it("mỗi phần gọi API chuyển tiếp MỘT lần cho mọi người + một lần cho nhóm; phần sau đi sau khi phần trước xong ở mọi nơi", async () => {
    const s = setup();
    assert.equal(s.forward(["u-lan", "u-binh", "g-1"], "Nhờ mọi người xem").ok, true);
    await s.drain();
    assert.deepEqual(s.log, [
      "chuyển tiếp user [u-lan,u-binh]: Dê trắng gặm lá",
      "chuyển tiếp group [g-1]: Dê trắng gặm lá",
      "chuyển tiếp user [u-lan,u-binh]: Dê đen leo dốc",
      "chuyển tiếp group [g-1]: Dê đen leo dốc",
      "chuyển tiếp user [u-lan,u-binh]: Nhờ mọi người xem",
      "chuyển tiếp group [g-1]: Nhờ mọi người xem",
    ]);
    assert.ok(s.items().every((i) => i.status === "sent" && i.sentMsgId));
  });

  it("Zalo từ chối một nơi: nơi đó gửi lại thành tin thường MỘT lần, các nơi khác giữ kết quả chuyển tiếp", async () => {
    const s = setup((ids, call) =>
      call === 1 ? new Map(ids.map((id) => [id, id === "u-binh" ? { ok: false, code: "114" } : { ok: true, msgId: `m-${id}` }])) : new Map(ids.map((id) => [id, { ok: true, msgId: `n${call}-${id}` }])),
    );
    s.forward(["u-lan", "u-binh"]);
    await s.drain();
    assert.deepEqual(s.log.slice(0, 2), ["chuyển tiếp user [u-lan,u-binh]: Dê trắng gặm lá", "tin thường u-binh: Dê trắng gặm lá"]);
    assert.deepEqual([s.statusOf("u-lan"), s.statusOf("u-binh")], [["sent", "sent"], ["sent", "sent"]]);
    assert.equal(getKillSwitch(s.db).killed, false);
  });

  it("Zalo trả lỗi cho cả lần gọi: mọi nơi gửi thành tin thường", async () => {
    const s = setup((_ids, call) => (call === 1 ? new ZaloApiError("tham số sai", 112) : undefined!));
    s.forward(["u-lan", "u-binh"]);
    await s.sender.tick();
    assert.deepEqual(s.log, ["chuyển tiếp user [u-lan,u-binh]: Dê trắng gặm lá", "tin thường u-lan: Dê trắng gặm lá", "tin thường u-binh: Dê trắng gặm lá"]);
  });

  it("mạng chưa sẵn sàng: cả lượt trở về hàng đợi (không hỏng, không khóa), lát sau gửi lại đúng phần đó", async () => {
    const s = setup((_ids, call) => (call === 1 ? fetchFailed("ENOTFOUND") : undefined!));
    s.forward(["u-lan", "u-binh"]);
    const wait = await s.sender.tick();
    assert.ok(wait >= 10_000);
    assert.deepEqual(s.statusOf("u-lan"), ["approved", "approved"]);
    assert.equal(getKillSwitch(s.db).killed, false);
    s.advance(15_000);
    await s.drain();
    assert.deepEqual(s.log.filter((l) => l.startsWith("chuyển tiếp user")).length, 3, "lần hỏng + hai phần");
    assert.deepEqual(s.statusOf("u-binh"), ["sent", "sent"]);
  });

  it("Zalo không nhắc tới một nơi trong câu trả lời: nơi đó hỏng (không rõ đã tới chưa) và khóa, không gửi lại", async () => {
    const s = setup((ids) => new Map(ids.filter((id) => id !== "u-lan").map((id) => [id, { ok: true, msgId: `m-${id}` }])));
    s.forward(["u-lan", "u-binh"]);
    await s.drain();
    assert.deepEqual(s.statusOf("u-lan"), ["failed", "failed"], "chuỗi tới Lan đã hỏng: phần sau không gửi nữa");
    assert.match(s.items()[0]!.error ?? "", /không trả mã tin/);
    assert.equal(getKillSwitch(s.db).killed, true);
    assert.deepEqual(s.statusOf("u-binh"), ["sent", "approved"], "khóa rồi thì phần sau chờ mở khóa");
  });

  it("nhiều người lạ không nhận tin từ mình (mã 127): không gửi lại, không khóa, phần sau bỏ qua họ; bạn bè bị mã đó thì vẫn gửi lại", async () => {
    const strangers = ["u-la", "u-la-2", "u-la-3", "u-la-4"];
    const s = setup((ids, call) => new Map(ids.map((id) => [id, call === 1 && id !== "u-lan" ? { ok: false, code: "127" } : { ok: true, msgId: `m${call}-${id}` }])));
    for (const u of strangers.slice(1)) upsertMessage(s.db, sampleMessage({ msgId: `m-${u}`, threadId: u, senderId: u, text: "x" }), { source: "live", receivedAt: T0.toISOString() });
    assert.equal(s.forward(["u-lan", "u-binh", ...strangers]).ok, true);
    await s.drain();
    assert.deepEqual(s.log, [
      `chuyển tiếp user [u-lan,u-binh,${strangers.join(",")}]: Dê trắng gặm lá`,
      "tin thường u-binh: Dê trắng gặm lá",
      "chuyển tiếp user [u-lan,u-binh]: Dê đen leo dốc",
    ]);
    for (const u of strangers) assert.deepEqual(s.statusOf(u), ["failed", "failed"]);
    assert.match(s.items().find((i) => i.threadId === "u-la")!.error ?? "", /không nhận tin từ bạn.*127/);
    assert.equal(getKillSwitch(s.db).killed, false);
  });

  it("người lạ hỏng ở phần trước: phần sau tới người đó không gửi nữa, nơi khác vẫn nhận đủ", async () => {
    const s = setup((ids, call) => (call === 1 ? new Map(ids.map((id) => [id, id === "u-la" ? { ok: false, code: "5" } : { ok: true, msgId: `m-${id}` }])) : undefined!));
    // Gửi lại kiểu thường tới người lạ cũng hỏng
    const sendText = s.sender["d"].sendText;
    s.sender["d"].sendText = async (threadId, ...rest) => {
      if (threadId === "u-la") throw new Error("người này chặn tin người lạ");
      return sendText(threadId, ...rest);
    };
    s.forward(["u-lan", "u-la"]);
    await s.drain();
    assert.deepEqual(s.statusOf("u-la"), ["failed", "failed"]);
    assert.match(s.items().find((i) => i.threadId === "u-la" && i.partNo === 2)!.error ?? "", /phần trước của chuỗi/);
    assert.deepEqual(s.statusOf("u-lan"), ["sent", "sent"]);
    assert.equal(getKillSwitch(s.db).killed, false);
  });
});

describe("chuyển tiếp tin có định dạng tới nhiều nơi", () => {
  it("một lần gọi cho mọi người + một lần cho nhóm, kèm định dạng; không gửi lại từng nơi", async () => {
    const s = setup();
    assert.equal(s.forwardStyled(["u-lan", "u-binh", "u-la", "g-1"]).ok, true);
    await s.drain();
    assert.deepEqual(s.log, [`chuyển tiếp user [u-lan,u-binh,u-la]: ${STYLED_TEXT}`, `chuyển tiếp group [g-1]: ${STYLED_TEXT}`]);
    for (const r of s.requests) {
      assert.deepEqual(JSON.parse(String(r.msgInfo.rtfProps)), { styles: STYLES, ver: 0 });
      assert.ok(r.decorLog);
    }
    assert.ok(s.items().every((i) => i.status === "sent" && i.sentMsgId));
  });

  it("Zalo từ chối một nơi: riêng nơi đó gửi lại MỘT lần thành tin thường, vẫn còn định dạng", async () => {
    const s = setup((ids) => new Map(ids.map((id) => [id, id === "u-binh" ? { ok: false, code: "114" } : { ok: true, msgId: `m-${id}` }])));
    s.forwardStyled(["u-lan", "u-binh"]);
    await s.drain();
    assert.deepEqual(s.log, [`chuyển tiếp user [u-lan,u-binh]: ${STYLED_TEXT}`, `tin thường u-binh: ${STYLED_TEXT} (định dạng ${JSON.stringify(STYLES)})`]);
    assert.deepEqual([s.statusOf("u-lan"), s.statusOf("u-binh")], [["sent"], ["sent"]]);
  });

  it("lời nhắn có định dạng không có tin gốc để dẫn: gửi từng nơi kiểu thường, vẫn còn định dạng", async () => {
    const s = setup();
    s.forwardStyled(["u-lan", "u-binh"], "Nhờ mọi người xem");
    await s.drain();
    const note = `Nhờ mọi người xem (định dạng ${JSON.stringify([{ start: 0, len: 3, st: "b" }])})`;
    assert.deepEqual(s.log, [`chuyển tiếp user [u-lan,u-binh]: ${STYLED_TEXT}`, `tin thường u-lan: ${note}`, `tin thường u-binh: ${note}`]);
  });
});
