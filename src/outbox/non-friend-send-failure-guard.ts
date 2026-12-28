import type { DatabaseSync } from "node:sqlite";
import { markSendFailed, type OutboxItem } from "../storage/outbox-store.js";
import { setKillSwitch } from "../storage/send-control-store.js";
import { isFriend } from "../storage/thread-directory-store.js";

/** Số NGƯỜI chưa kết bạn khác nhau gửi hỏng liền nhau thì bật khóa khẩn cấp */
export const NON_FRIEND_FAILURE_LIMIT = 3;
const STREAK_SCAN_LIMIT = 50;
/** Mã Zalo trả khi người nhận không nhận tin từ mình ("Không thể nhận tin nhắn từ bạn.") */
const RECIPIENT_REFUSES_CODE = "127";
/** Lời lỗi ghi cho mục bị từ chối bằng mã trên; cũng là dấu để bỏ mục đó khỏi chuỗi hỏng liền nhau */
const REFUSED_BY_NON_FRIEND = `Người chưa kết bạn này không nhận tin từ bạn (Zalo từ chối, mã ${RECIPIENT_REFUSES_CODE}).`;

/** Người CHƯA kết bạn không nhận tin từ mình: gửi lại kiểu khác phần lớn vẫn bị từ chối, nên không gửi lại */
export function isRefusedByNonFriend(db: DatabaseSync, item: OutboxItem, code: string | number | null): boolean {
  return String(code) === RECIPIENT_REFUSES_CODE && item.threadType === "user" && !isFriend(db, item.threadId);
}

/**
 * Ghi một lần gửi hỏng và quyết định có bật khóa khẩn cấp không (người dùng chốt 2026-11-14, mã 127 chốt 2026-12-26). `code` =
 * mã lỗi Zalo trả, null nếu không phải Zalo từ chối.
 * - Người CHƯA kết bạn từ chối bằng mã 127: coi là lỗi của riêng người đó, không tính vào chuỗi hỏng liền nhau bên dưới (không
 *   cộng, cũng không xóa chuỗi). Chưa rõ Zalo có dùng mã này khi giới hạn nick không; nếu có thì kho không tự khóa.
 * - Tin 1-1 tới người CHƯA kết bạn hỏng vì lỗi khác: có thể là lỗi của riêng người đó, chỉ đánh hỏng tin này. Nhưng
 *   NON_FRIEND_FAILURE_LIMIT người khác nhau hỏng liền nhau thì nhiều khả năng chính nick bị Zalo giới hạn nhắn người lạ: bật
 *   khóa, gửi tiếp chỉ hỏng thêm.
 * - Tin tới bạn bè / nhóm: lỗi đầu tiên bật khóa như cũ.
 */
export function recordSendFailure(db: DatabaseSync, item: OutboxItem, message: string, code: string | number | null = null): { killed: boolean } {
  if (isRefusedByNonFriend(db, item, code)) {
    markSendFailed(db, item.id, REFUSED_BY_NON_FRIEND);
    return { killed: false };
  }
  if (item.threadType === "group" || isFriend(db, item.threadId)) {
    markSendFailed(db, item.id, message);
    setKillSwitch(db, true, `Lỗi khi gửi #${item.id}: ${message}`);
    return { killed: true };
  }
  markSendFailed(db, item.id, `Không gửi được tới người chưa kết bạn: ${message}`);
  if (failingNonFriendsInARow(db).size < NON_FRIEND_FAILURE_LIMIT) return { killed: false };
  setKillSwitch(
    db,
    true,
    `${NON_FRIEND_FAILURE_LIMIT} người chưa kết bạn liền nhau gửi hỏng (gần nhất #${item.id}: ${message}) - có thể nick đang bị Zalo giới hạn nhắn người lạ`,
  );
  return { killed: true };
}

/**
 * Những người chưa kết bạn trong chuỗi lần gửi hỏng liền nhau mới nhất (chỉ xét lần gửi tới người chưa kết bạn đã thật sự
 * gọi Zalo, bỏ qua người từ chối bằng mã 127), dừng ở lần gửi được gần nhất.
 */
function failingNonFriendsInARow(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(
      `SELECT o.thread_id, o.status FROM outbox o
       LEFT JOIN threads t ON t.thread_id = o.thread_id AND t.thread_type = 'user'
       WHERE o.thread_type = 'user' AND COALESCE(t.is_friend, 0) = 0
         AND o.sending_started_at IS NOT NULL AND o.status IN ('sent', 'failed') AND o.error IS NOT ?
       ORDER BY o.sending_started_at DESC, o.id DESC LIMIT ?`,
    )
    .all(REFUSED_BY_NON_FRIEND, STREAK_SCAN_LIMIT) as Array<{ thread_id: string; status: string }>;
  const people = new Set<string>();
  for (const r of rows) {
    if (r.status !== "failed") break;
    people.add(r.thread_id);
  }
  return people;
}
