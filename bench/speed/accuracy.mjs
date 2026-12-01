// MONOMEM_HOME=<dir> MONOMEM_AUDIT_LOG=<dir>/a.log node accuracy.mjs <root> <homeDir> [--list]
// Small synthetic retrieval set, keyword mode only (no model, no network): recall@1/5/10 and MRR by category.
//   paraphrase : the query says it in other words than the note
//   twin       : an old note and a newer note that restates it with a changed value; the newer one is the gold
//   hop        : the answer note shares no word with the question except through a second note (gold = answer note)
// ~120 distractor notes share topic words with the gold notes but state other facts.
import { join } from "node:path";
const root = process.argv[2], d = process.argv[3], LIST = process.argv.includes("--list");
const { Store } = await import(`file:///${root}/dist/src/store.js`);
const ss = await import(`file:///${root}/dist/src/search-service.js`);
const store = new Store(join(d, "state.db"));
const add = (title, body) => store.create({ title, body }, { lint: "none" }).id;

const PARA = [
  ["Billing database", "We chose Postgres for the billing database after the migration.", "which datastore holds our invoices"],
  ["Laptop purchase", "Dana bought a new laptop for the design work in March.", "what computer did Dana acquire"],
  ["Contractor ended", "The contractor was terminated after the second missed deadline.", "who got fired for being late"],
  ["Deploy day", "Production releases ship on Tuesday mornings.", "when do we publish to production"],
  ["Office address", "The office is at 12 Harbor Street, second floor.", "where is our workplace located"],
  ["Allergy note", "Sam is allergic to peanuts and tree nuts.", "which foods make Sam sick"],
  ["Wifi password", "The guest wifi passphrase is on the fridge whiteboard.", "where can visitors find the internet login"],
  ["Car service", "The company vehicle needs an oil change every 5000 km.", "how often does the automobile need servicing"],
  ["Hiring plan", "We plan to recruit two backend engineers before summer.", "how many developers are we employing soon"],
  ["Latency goal", "Search latency must stay under 50 ms at the 95th percentile.", "what is the speed target for lookups"],
  ["Budget cap", "The marketing spend limit is 8000 dollars per month.", "what is the maximum we can pay on ads monthly"],
  ["Backup job", "A nightly snapshot of the database runs at 2 am.", "when is the data copied for safety"],
  ["Holiday", "Everyone is off on the first Monday of August.", "which day is the company vacation"],
  ["Refund rule", "Refunds are issued within 14 days of the request.", "how fast do we reimburse customers"],
  ["Rollback steps", "To undo a bad release run the revert script in ops.", "how do I roll back a broken deploy"],
  ["Meeting cadence", "The planning appointment happens every second Thursday.", "how often is the schedule meeting held"],
  ["Mom birthday", "Mother's birthday is on the ninth of June.", "when does my mom celebrate"],
  ["Retry policy", "Failed webhooks are retried three times with backoff.", "what happens when a callback does not succeed"],
  ["Pricing tiers", "The pro plan costs 29 dollars and the team plan 99 dollars.", "how much do the subscriptions charge"],
  ["Stuck jobs", "A frozen queue worker is restarted by the watchdog after ten minutes.", "what unblocks a hung background process"],
  ["Logging", "Application logs are kept for 30 days and then deleted.", "how long are records retained before removal"],
  ["Support hours", "Customer support answers from 9 to 5 on weekdays.", "when can a client reach the help desk"],
  ["Laptop policy", "Staff must encrypt every notebook disk before travel.", "do we need to protect storage on computers when traveling"],
  ["Vendor contract", "The hosting agreement renews each January and needs sign off.", "when must we approve the provider deal again"],
];
const TWIN = [
  ["Deploy region", "Production runs in us-east-1.", "Production now runs in eu-west-1 after the move.", "which region is production in"],
  ["Support email", "Customer questions go to help@acme.test.", "Customer questions go to care@acme.test since the rename.", "what address handles customer questions"],
  ["Plan price", "The pro plan costs 19 dollars a month.", "The pro plan costs 29 dollars a month from this quarter.", "what does the pro plan cost"],
  ["Team lead", "Maria leads the payments team.", "Priya leads the payments team now that Maria moved on.", "who leads the payments team"],
  ["Node version", "Services run on Node 20.", "Services run on Node 24 after the upgrade.", "which Node version do services run"],
  ["Backup time", "Backups start at 1 am.", "Backups start at 3 am to avoid the batch job.", "when do backups start"],
  ["Office day", "The team is in the office on Mondays.", "The team is in the office on Wednesdays now.", "which day is the team in the office"],
  ["Retention", "Logs are kept 14 days.", "Logs are kept 30 days after the audit request.", "how many days are logs kept"],
  ["CI provider", "Builds run on CircleCI.", "Builds run on GitHub Actions since the switch.", "where do builds run"],
  ["Rate limit", "The API allows 60 requests per minute.", "The API allows 120 requests per minute after the plan change.", "how many requests per minute does the API allow"],
];
const HOP = [
  ["Ownership", "Lena owns the Atlas service.", "Atlas pages the on-call rotation named Copper.", "Who gets paged for Lena's service", "Copper"],
  ["Mentor", "Omar mentors Jules during onboarding.", "Jules works in the Tokyo office on mobile.", "Which office does Omar's mentee work in", "Tokyo"],
  ["Vendor", "Billing exports are produced by Ledgerly.", "Ledgerly support number is 555-0142.", "What phone number do I call about billing exports", "555-0142"],
  ["Project", "Project Falcon is led by Nia.", "Nia is on leave until the fifteenth.", "Is the person leading Falcon available", "leave"],
  ["Pipeline", "The nightly report is built by the Orion pipeline.", "Orion fails when the warehouse is locked for maintenance.", "Why does the nightly report fail", "maintenance"],
  ["Alias", "Staging is also called Sandbox2.", "Sandbox2 resets every Sunday at midnight.", "When does staging reset", "Sunday"],
];
const FILL_TOPICS = ["billing", "laptop", "contractor", "deploy", "office", "wifi", "vehicle", "hiring", "latency", "budget", "backup", "holiday", "refund", "rollback", "meeting", "webhook", "pricing", "queue", "logs", "support", "vendor", "region", "email", "plan", "team", "service", "report", "staging", "pipeline"];
const FILL_FACTS = ["is reviewed every quarter", "was discussed in the last retro", "has an open ticket nobody owns", "needs a written policy", "is documented in the wiki", "changed owners twice this year", "was audited in spring", "is on the roadmap for next year", "should be simplified", "caused confusion during onboarding"];
let s = 3; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (a) => a[Math.floor(rnd() * a.length)];
for (let i = 0; i < 120; i++) add(`${pick(FILL_TOPICS)} ${pick(FILL_TOPICS)} note ${i}`, `The ${pick(FILL_TOPICS)} ${pick(FILL_FACTS)}; the ${pick(FILL_TOPICS)} ${pick(FILL_FACTS)}.`);

const cases = [];
for (const [t, b, q] of PARA) cases.push({ cat: "paraphrase", q, gold: add(t, b) });
for (const [t, o, n, q] of TWIN) { add(t, o); await new Promise((r) => setTimeout(r, 4)); cases.push({ cat: "twin", q, gold: add(t, n) }); }
for (const [t, a, b, q] of HOP) { add(t, a); cases.push({ cat: "hop", q, gold: add(t + " detail", b) }); }

const acc = {};
for (const c of cases) {
  const res = await ss.runSearch(store, c.q, { mode: "keyword", limit: 10 });
  const ids = (Array.isArray(res) ? res : []).map((n) => n.id);
  const rank = ids.indexOf(c.gold) + 1;
  const a = (acc[c.cat] ??= { n: 0, r1: 0, r5: 0, r10: 0, mrr: 0 });
  a.n++; if (rank === 1) a.r1++; if (rank >= 1 && rank <= 5) a.r5++; if (rank >= 1) a.r10++; if (rank) a.mrr += 1 / rank;
  if (LIST && rank !== 1) console.log(c.cat, rank || "miss", "|", c.q);
}
const all = { n: 0, r1: 0, r5: 0, r10: 0, mrr: 0 };
for (const a of Object.values(acc)) for (const k of Object.keys(all)) all[k] += a[k];
acc.all = all;
for (const [k, a] of Object.entries(acc)) console.log(k.padEnd(10), `n=${a.n}`, `R@1=${(a.r1 / a.n).toFixed(2)}`, `R@5=${(a.r5 / a.n).toFixed(2)}`, `R@10=${(a.r10 / a.n).toFixed(2)}`, `MRR=${(a.mrr / a.n).toFixed(3)}`);
store.close();
