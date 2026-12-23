// The dashboard served at GET "/" (page), GET /dashboard.js (script) and GET /favicon.ico. No framework, no external
// requests. The page holds no data; every data call carries the key (kept in sessionStorage for that tab only).
// The parts live in src/ui/: css.ts (design system), page.ts (markup), js-*.ts (script), assets.ts (manifest and icons).
import { PAGE_HTML } from "./ui/page.js";
import { CORE_JS, HUMAN_JS, BOOT_JS } from "./ui/js-core.js";
import { NOTES_JS } from "./ui/js-notes.js";
import { REVIEW_JS } from "./ui/js-review.js";
import { ACTIVITY_JS } from "./ui/js-activity.js";
import { SETTINGS_JS } from "./ui/js-settings.js";
import { ACTIONS_JS } from "./ui/js-actions.js";
import { LIVE_JS } from "./ui/js-live.js";

export const DASHBOARD_HTML = PAGE_HTML;
export const DASHBOARD_JS = [CORE_JS, HUMAN_JS, NOTES_JS, REVIEW_JS, ACTIVITY_JS, SETTINGS_JS, ACTIONS_JS, LIVE_JS, BOOT_JS].join(String.fromCharCode(10));

// The app icon at 64 px (docs/brand/favicon-64.png, written by scripts/stamp-brand-marks.py), served at GET /favicon.ico without a token.
export const FAVICON_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAESElEQVR42u1bT2giVxj/vdcoxERM6SElhy7Bg6VNZ1xwLwFxE6qQQ4jpbantpRfbXroQ8ZZ/lNKsgV0KWebSS2vYvTQmu4elWjYRy16yZXVaCjmEYg7S3BTdlBqY19NIjeOfOI5/ZvyOznvP+f2+73vfb97MR9CCWXivk0jwMwIPGJyEYAJ9aIwhD4I0YUgyiv2LTCLdbA5pdHF0xuenRFoDIU4MojGWlhjd+OeP+P61CLDxnolLZo4R4DZ0YAw4MpHyciGTzDclwMJ7nZBw2K9hrio9KOaupgU1AngAIAQTkHBo4b1OxQiw8Z6JS8n8lx7BX40EEy1Py+lQiYBLZo7pHbwcCZfMHKtKgdEZn18vG15LJAC3R2d8/goBlEhrMJjJmImF9zoJwysY0BjBTUok+GFQIxL8lBF4jEoAI/BQMDhhWAbgpEYofY1KIoXBbUjAkACVZrOOw+3icWNqsms3fWNqEm4XD5t1XPVaI2omB5Z82AoFKzeyE91DOCJoCn4rFMSXgY8AAIViCeGIgOhBvP2NcIzzsnY9/+ezH2q8cOfuOp4+f6EJ+MX5WTy6v171W6FYwnsLn6JQLHU3BTiHXTEEhc0VcA57x8FzDjuEzRVFR6j5v45vgjbrOJ59H+lIfra6pnhy2l9VoJMktLJWu+GvaRmsF7LXNa1Sqis6YHF+VhUJwuYKFudnB1sIBZZ8CCz5ujavL5XgdT2pNnL6Ugo/ur/eEglKtX6gCPhG+LHutW9Dnzed32hM6mWm/wlIHYsIrm7X1fCt6HwlC65uI/VSHIwUiB7EsRPda8uDSmN2onuq9H5P9oBwRKgiIZs7R/ieUPMUefWpLnxPQDZ3XgVeywesES03mHBEwMPdGN6ZerviWZt1HFuhYE2Jix7EEY4IEE9O8f7CJ3C7eJzl/q4iY+AIkD0vg5BlrZKyCyz5wL1rx8JnIRSKJU02vJ6fCD1+sNZQ1nIOOx4/WNPnkRjnsMPt4puOc7t4TbV/zwhw3+I1GTswBNisY5qMHRgCzq6xm59pvPP3hIDUcUaTsQNDQDZ3rqgOlVRfVo8RIAujRpJWFkPdtBF02YKr2/j1NxFffLxcKXfiySke7sY00/t9RYDs6V6A7UoKuG9xXQfRisDqOAH1jqILxdeaAa23dk+OxcWT05pXYNncuaahHT2I11SIp89fqHox8oZ50r7e7uSffj6qfGuaOhZx5+6GKm80s3/LZew+SWDyrTdRKJWw+ySBr77+TtWabb8cxfD7gCEB+iCAMeSNCp4x5CkI0oZ1P0GaEoakYfEzJCmj2DdsClDsEwAY++DDVwPbGaaio+z177/cpAAgMbphNO/LmCs9QxbOe2iUrhEGHF2IibkqHWAi5WUjlETGkDeR8nKNECpkknlQzOmZBLl38P8NlFVK8CKTSOuVhJYaJ2USTLQ8zYAjPeW8iZanlZqph83TMHj7/H9fjMOLYlP3TwAAAABJRU5ErkJggg==",
  "base64",
);
