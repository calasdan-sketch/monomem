// S3: "last looked" markers for chats. Writer W (another app) saves notes. Then:
//   case 1: two chats of the SAME app (same MONOMEM_CLIENT, two processes). Chat 1 calls catch_up and sees the notes.
//           Does chat 2 still see them (separate marker) or are they swallowed (shared marker)?
//   case 2: chat 1 and chat 2 of DIFFERENT apps.
//   case 3: one chat closes and reopens (a new window of the same app): does it get a fresh marker?
// Intended design (src/chat.ts): every window has its own marker, named app@<6 hex>. This scenario measures that.
import { openMany, closeAll } from "../lib.mjs";

const recentTitles = (r) => (r.data?.changes?.recent ?? []).map((x) => x.title);
const consumer = (r) => r.data?.changes?.consumer;

export default {
  id: 3,
  name: "Two chats of the same app: shared vs separate marker",
  criteria: "same-app chats have different marker names and each sees every new note once; a second catch_up in the same chat sees none; a reopened window starts a fresh marker",
  async run({ adapter, mkHome }) {
    const home = mkHome("s3");
    const W = await adapter.open({ home, client: "writer-app" });
    const c1 = await adapter.open({ home, client: "same-app" });
    const c2 = await adapter.open({ home, client: "same-app" });
    const d1 = await adapter.open({ home, client: "other-app" });
    await Promise.all([c1, c2, d1].map((c) => c.catchUp())); // baseline: reset markers
    const titles = ["alpha-1", "alpha-2", "alpha-3"];
    for (const t of titles) await W.save({ title: t, body: `body ${t}` });
    const r1 = await c1.catchUp(), r2 = await c2.catchUp(), r3 = await d1.catchUp();
    const again1 = await c1.catchUp();
    const has = (r) => titles.filter((t) => recentTitles(r).includes(t)).length;
    // case 3: reopen a window of same-app
    await c1.close();
    const c1b = await adapter.open({ home, client: "same-app" });
    const rb = await c1b.catchUp();
    await closeAll([W, c2, d1, c1b]);
    const m = {
      markers: { same_app_chat1: consumer(r1), same_app_chat2: consumer(r2), other_app: consumer(r3), reopened: consumer(rb) },
      same_app_chat1_saw: has(r1), same_app_chat2_saw: has(r2), other_app_saw: has(r3), chat1_second_call_saw: has(again1),
      reopened_saw_of_3: has(rb), reopened_marker_reset: !!rb.data?.changes?.markerReset,
    };
    const separate = m.markers.same_app_chat1 && m.markers.same_app_chat1 !== m.markers.same_app_chat2;
    const pass = !!separate && m.same_app_chat1_saw === 3 && m.same_app_chat2_saw === 3 && m.other_app_saw === 3 && m.chat1_second_call_saw === 0 && m.reopened_marker_reset && m.markers.reopened !== m.markers.same_app_chat1;
    return { pass, metrics: m, notes: [
      `marker names: ${JSON.stringify(m.markers)}`,
      `same app: chat1 saw ${m.same_app_chat1_saw}/3, chat2 saw ${m.same_app_chat2_saw}/3 -> ${separate ? "separate markers (nothing swallowed)" : "SHARED marker"}`,
      `a reopened window got a ${m.reopened_marker_reset ? "fresh" : "continued"} marker and saw ${m.reopened_saw_of_3}/3 of the earlier notes (a fresh marker looks back a fixed window, so it can re-show old changes)`,
    ] };
  },
};
