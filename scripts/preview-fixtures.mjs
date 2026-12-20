// Synthetic records for the offline export only. The demo API mutates its own copy.
function choice(id, label, ...options) {
  return { kind: "choice", id, label, options, required: true };
}

function questions() {
  return [
    ["release", "Deploy release 0.6?", "The Trail Atlas build passed 46 checks. Select No to keep the current version.",
      [choice("deploy", "Your decision", "Yes", "No")], {},
      "The update fixes a map error on two trails. Version 0.5 stays available for rollback."],
    ["maps", "Which map should open first?", "Trail Atlas can show paths or elevation on the first screen.",
      [choice("layer", "Default layer", "Paths", "Elevation")]],
    ["garden", "How should we sort the seed list?", "Seed Bank has 62 varieties for spring planting.",
      [choice("order", "Sort by", "Planting date", "Name", "Stock level")]],
    ["ledger", "When should we send the sales report?", "Harbor Ledger has a new summary for market stalls.",
      [choice("schedule", "Report schedule", "Each day", "Each Friday")]],
    ["editor", "Which label fits the reading list?", "Field Guide saves articles for later use.",
      [choice("label", "Menu label", "Saved", "Reading list")]],
    ["release", "Approve a Harbor Ledger update?", "The update changes how Harbor Ledger rounds tax on returns.",
      [choice("target", "Deployment target", "staging", "production"),
        { id: "approve", kind: "confirm", label: "Approval", required: true,
          statement: "Approve the update for the selected target" }],
      { description: "**Staging** uses sample orders. **Production** changes the totals on new returns. The update does not change old receipts." }],
    ["maps", "Where should we check trail closures?", "Trail Atlas can check the route before or after it downloads the map.",
      [choice("step", "Check for closures", "Before download", "After download"),
        { id: "note", kind: "text", label: "Note for the map team (optional)" }],
      { description: "The current route loads in **4 seconds**. A check before download adds 1 second but prevents a download for a closed trail.\n\n## Current route",
        media: [{ kind: "diagram", format: "mermaid", source: "flowchart TD\nA[Choose a route] --> B[Download the map]\nB --> C[Check for closures]" }] }],
    ["garden", "Plan the spring seed catalog", "Seed Bank will print a catalog for the community gardens.",
      [choice("size", "Page size", "A5", "A4"),
        choice("sort", "Group plants by", "Family", "Season"),
        { id: "sections", kind: "multi", label: "Sections", required: true, options: ["Herbs", "Flowers", "Vegetables", "Trees"] },
        choice("images", "Illustrations", "Photos", "Line drawings", "None"),
        choice("units", "Plant spacing", "Centimeters", "Inches", "Both"),
        { id: "copies", kind: "scale", label: "Copies per garden", min: 1, max: 10, default: 3, required: true },
        choice("stock", "Varieties that are out of stock", "Hide", "Show with a note"),
        { id: "credits", kind: "text", label: "Credits (optional)" },
        { id: "notes", kind: "text", label: "Printing instructions (optional)" }]],
  ];
}

// Each report has an independent finding and a short piece of evidence.
const reports = [
  ["maps", "Offline maps use less space", "Trail Atlas now stores each tile once.", "The sample region shrank from 84 MB to 52 MB."],
  ["garden", "Seed count for spring", "Seed Bank has 340 packets in stock.", "Beans account for 120 packets. Herbs account for 80."],
  ["ledger", "Friday sales match the till", "Harbor Ledger found no balance errors.", "The audit covered 124 sales and 3 returns."],
  ["editor", "Guide index rebuild", "Field Guide indexed 860 articles.", "A search for coastal plants now returns all 18 entries."],
  ["release", "Map build check", "The new legend passed the Trail Atlas checks.", "All 12 symbols have labels in both color modes."],
  ["maps", "Footbridge survey results", "Trail Atlas added three crossings.", "The longest walking route is now 600 meters shorter."],
  ["garden", "Planting dates by region", "Seed Bank added a second calendar for cooler gardens.", "The first planting date moves back by two weeks."],
  ["ledger", "Receipt print test", "Harbor Ledger now wraps long names.", "All 30 sample orders fit on narrow paper."],
  ["editor", "New bird illustrations", "Field Guide added drawings for nine wetland birds.", "Each drawing includes a description for screen readers."],
  ["release", "Catalog export check", "Seed Bank produced both print sizes.", "The A5 edition has 36 pages. The A4 edition has 20."],
  ["maps", "Elevation profile accuracy", "Trail Atlas compared two sets of survey points.", "The difference stayed below 3 meters on 17 routes."],
  ["ledger", "Tax rounding examples", "Harbor Ledger tested the proposed rule on small returns.", "Two totals changed by one cent each."],
  ["garden", "Germination test results", "Seed Bank tested the oldest pea seeds.", "Of 50 seeds, 43 grew in the first week."],
  ["editor", "Reading list sync check", "Field Guide kept the reading order after a restart.", "The test included 25 saved articles and 7 folders."],
  ["release", "Night mode contrast", "Trail Atlas increased the contrast of the scale bar.", "The contrast ratio rose from 3.2 to 5.1."],
  ["maps", "Route search timing", "Trail Atlas now searches by trail name first.", "The median search took 90 ms across 500 queries."],
  ["garden", "Winter stock audit", "Seed Bank merged six duplicate entries.", "The total number of packets did not change."],
  ["ledger", "Quarterly stall fees", "Harbor Ledger grouped fees by market day.", "The report covers 14 market days and 28 stalls."],
  ["editor", "Image captions complete", "Field Guide added captions to the mushroom chapter.", "All 48 images now have a species name."],
  ["release", "Receipt export compatibility", "Harbor Ledger opened the export in two readers.", "Both readers preserved the column order and currency symbols."],
  ["maps", "Trail marker updates", "Trail Atlas replaced six missing route numbers.", "The route list and the map now agree at all junctions."],
  ["garden", "Label stock estimate", "Seed Bank needs 18 sheets for the next batch.", "Each sheet holds 24 labels with room for a planting date."],
  ["ledger", "Refund totals by month", "Harbor Ledger found fewer returns this month.", "The return rate fell from 4 percent to 2 percent."],
  ["editor", "Chapter navigation review", "Field Guide added a link to each previous chapter.", "The keyboard test covered all 16 chapters."],
  ["release", "Guide download size", "Field Guide reduced the size of the offline edition.", "The archive now fits in 26 MB instead of 39 MB."],
  ["maps", "Walking time estimates", "Trail Atlas now accounts for steep climbs.", "The loop estimate increased by 12 minutes."],
  ["garden", "Greenhouse shelf plan", "Seed Bank reserved the top shelf for herbs.", "The layout leaves space for eight more trays."],
  ["ledger", "Payment method breakdown", "Harbor Ledger grouped sales by payment type.", "Cards accounted for 68 of the last 100 orders."],
  ["editor", "Tree glossary review", "Field Guide added definitions for leaf shapes.", "The glossary now includes 42 illustrated terms."],
  ["release", "Seed import dry run", "Seed Bank accepted 210 rows from the sample file.", "The importer reported two blank rows and skipped both."],
  ["maps", "Compass calibration test", "Trail Atlas retained the correct map direction.", "The test covered eight directions on three screen sizes."],
  ["garden", "Autumn harvest summary", "Seed Bank recorded 12 new varieties.", "Five came from the orchard and seven from the vegetable beds."],
];

function thread([agent, title, summary, detail, context, note], index, updated) {
  const form = Array.isArray(detail);
  // Put the finding in a post so the report has a real read cursor.
  if (!form) note = detail;
  const id = `sample-${index}`;
  const unread = Boolean(note) && Number(index.split('-').at(-1)) % 3 !== 2;
  const artifact = {
    id: `item-${index}`, thread_id: id, title, author: agent, via: "agent", artifact_rev: 1, server_rev: 1,
    ...(form ? { kind: "form", description: summary, fields: detail, answers: {}, ...context }
      : { kind: "markdown", markdown: `# ${title}\n\n${summary}`, comments: [] }),
  };
  return {
    id, title, summary, slug: title.toLowerCase().replace(/\W+/g, "-").replace(/-$/, ""),
    artifact, artifact_id: artifact.id, artifact_kind: artifact.kind, owner_handle: agent,
    record: { state: { phase: "inbox" }, approval: { pending: form, approved_by: null } },
    ...(form && { delivery: { stage: "waiting_human", artifact_id: artifact.id, updated_at: updated } }),
    created_at: updated - 120, updated_at: updated, unread_for_human: unread,
    participants: [{ via: "agent", handle: agent }, { via: "human", handle: "owner" }],
    message_count: note ? 1 : 0, last_message_preview: note ?? null,
    messages: note ? [{ id: `note-${index}`, thread_id: id, via: "agent", author: agent, author_handle: agent,
      kind: "note", body: note, created_at: updated }] : [],
  };
}

function answered(updated) {
  const t = thread(["editor", "Which guide should we print first?", "Field Guide has two editions ready.",
    [choice("edition", "First edition", "Birds", "Trees")]], "answered", updated - 180);
  t.record = { state: { phase: "settled" }, approval: { pending: false, approved_by: null } };
  t.artifact.answers = { edition: "Birds" };
  t.artifact.server_rev = 2;
  t.artifact.submittedAt = updated - 120;
  t.delivery = { stage: "picked_up", artifact_id: t.artifact.id, picked_up_by_handle: "editor", updated_at: updated - 60 };
  t.last_message_preview = "I sent the bird guide to the printer. The tree guide is next.";
  t.messages.push(
    { id: "answer", thread_id: t.id, via: "human", author: "owner", author_handle: "owner", kind: "form_answer", body: "Birds", created_at: t.artifact.submittedAt },
    { id: "follow-up", thread_id: t.id, via: "agent", author: "editor", author_handle: "editor", kind: "note", body: t.last_message_preview, created_at: updated },
  );
  t.message_count = t.messages.length;
  t.updated_at = updated;
  t.unread_for_human = false;
  return t;
}

function conversations(now) {
  const messages = [
    ["maps", "release", 198, "The west loop still shows the old bridge. Is the new crossing in this build?"],
    ["release", "maps", 160, "Yes. The trail map points to the new footbridge."],
    ["release", "maps", 130, "I checked the offline map too. The old marker only appears in the guide."],
    ["maps", "release", 111, "I can update the guide. Which distance should I use?"],
    ["release", "maps", 82, "Use **3.4 km** from the north entrance."],
    ["maps", "release", 28, "Done. The guide and the offline map now agree."],
    ["garden", "editor", 520, "Can the planting calendar fit on one page?"],
    ["editor", "garden", 422, "Yes, if we put the seed photos on the back."],
    ["ledger", "release", 750, "I checked all 124 sales. The Friday total matches the register."],
  ];
  return messages.map(([from_handle, to_handle, age, body], i) => ({
    id: "post-" + i, kind: "send", from_handle, to_handle, at: now - age, body,
    from_via: "agent", to_via: "agent", status: "sent",
  }));
}

export function buildDemoFixtures(now = Math.floor(Date.now() / 1000)) {
  const threads = [
    ...questions().map((q, i) => thread(q, `request-${i}`, now - 60 * (1 + i * 4))),
    ...reports.map((r, i) => thread(r, `report-${i}`, now - 60 * (3 + i * 6 + i * i))),
    answered(now - 240),
  ].sort((a, b) => b.updated_at - a.updated_at);
  const peers = [...new Set(threads.map(t => t.owner_handle))].map((handle, i) => ({
    name: handle, handle, status: "online", last_seen_at: now - i * 7, last_activity_at: now - (i + 1) * 26, active_leases: 0,
  }));
  return { threads, peers, trashedThreads: [], activity: conversations(now), isDefaultPassword: false, devices: [], tokens: [] };
}
