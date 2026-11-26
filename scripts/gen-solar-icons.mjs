#!/usr/bin/env node
// Builds src/shared/icons/solarIcons.js: the offline Solar icon set the dashboard uses.
//
// The app's icon names are Material Symbols names ("add", "content_copy", ...), used in ~700 places and in
// data tables. This file maps each one to a Solar icon (https://icones.js.org/collection/solar) and writes
// the SVG bodies for both families the Korsi rules allow:
//   linear   -> anything inside a control, row, menu or button
//   duotone  -> the icon that identifies a card, section, nav item or empty state
// Each entry lists candidates; the first that exists in BOTH families wins. If none does, the script fails,
// so a typo can never silently ship as a missing icon.
//
//   npm run gen:icons          rebuild
//   npm run check:icons        fail if the generated file is out of date
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const collection = require("@iconify-json/solar/icons.json");

const MAP = {
  arrow_forward: ["arrow-right"], arrow_back: ["arrow-left"], arrow_upward: ["arrow-up"], arrow_downward: ["arrow-down"],
  close: ["close-circle"], cancel: ["close-circle"], progress_activity: ["refresh-circle", "refresh"],
  add: ["add-circle"], content_copy: ["copy"], warning: ["danger-triangle"], error: ["danger-circle"],
  info: ["info-circle"], help: ["question-circle"], check: ["check"], check_circle: ["check-circle"],
  cloud: ["cloud"], cloud_queue: ["cloud"], cloud_upload: ["cloud-upload"], cloud_sync: ["cloud-check", "cloud"], cloud_off: ["cloud-cross", "cloud"],
  delete: ["trash-bin-trash", "trash-bin-2"], save: ["diskette"], edit: ["pen"], edit_note: ["pen-new-square", "notes"],
  expand_more: ["alt-arrow-down"], keyboard_arrow_down: ["alt-arrow-down"], keyboard_arrow_up: ["alt-arrow-up"],
  chevron_right: ["alt-arrow-right"], chevron_left: ["alt-arrow-left"],
  terminal: ["code-square", "command"], code: ["code"], data_object: ["braces"], data_array: ["code-scan", "braces"],
  smart_toy: ["bot"], psychology: ["brain"], psychology_alt: ["brain"], neurology: ["brain"],
  restore: ["history"], history: ["history"], open_in_new: ["square-arrow-right-up"],
  auto_awesome: ["stars-minimalistic", "stars"], blur_on: ["stars-minimalistic", "stars"], flare: ["sun"],
  record_voice_over: ["microphone-3"], mic: ["microphone"], speaker: ["speaker"], spatial_audio: ["music-notes"], music_note: ["music-note"], graphic_eq: ["soundwave"],
  layers: ["layers-minimalistic", "layers"], search: ["magnifier"], manage_search: ["magnifier-zoom-in"], saved_search: ["magnifier-bug"], image_search: ["gallery-send"],
  hub: ["share-circle", "share"], power_settings_new: ["power"], power_off: ["power"], toggle_on: ["power"], toggle_off: ["power"],
  image: ["gallery"], perm_media: ["gallery-wide"], download: ["download-minimalistic"], upload: ["upload-minimalistic"], file_upload: ["upload-minimalistic"], upload_file: ["upload-square", "upload"],
  bolt: ["bolt"], travel_explore: ["global"], language: ["global"], public: ["global"], water_drop: ["waterdrop"], surfing: ["waterdrop"], pool: ["swimming-pool", "waterdrop"],
  key: ["key"], vpn_key: ["key"], vpn_lock: ["shield-keyhole"], lock: ["lock"], lock_open: ["lock-unlocked"],
  wifi_tethering: ["wi-fi-router-round", "wi-fi-router"], wifi: ["wi-fi-router-minimalistic", "wi-fi-router"], wifi_off: ["wi-fi-router-minimalistic", "wi-fi-router"],
  playlist_add: ["playlist-minimalistic", "list-check"], play_circle: ["play-circle"], play_arrow: ["play"], stop_circle: ["stop-circle"], stop: ["stop"],
  memory: ["cpu"], developer_board: ["cpu-bolt", "cpu"], lan: ["server-square", "server"], dns: ["server"], router: ["server-square"],
  extension: ["puzzle"], api: ["code-2", "code"], tune: ["tuning-2", "tuning"], translate: ["translation"],
  shield: ["shield"], security: ["shield-check"], verified_user: ["shield-check"], shield_with_heart: ["shield-check"], shield_lock: ["shield-keyhole"],
  schedule: ["clock-circle"], hourglass_top: ["hourglass"], rocket_launch: ["rocket"], movie: ["clapperboard-play", "clapperboard"],
  link: ["link"], link_off: ["link-broken", "unlink"], folder_open: ["folder-open"], chat: ["chat-round-dots"], block: ["forbidden-circle"],
  volunteer_activism: ["hand-heart"], visibility: ["eye"], savings: ["wallet-money", "wallet"],
  refresh: ["refresh"], sync: ["refresh-circle"], sync_alt: ["transfer-horizontal"], restart_alt: ["restart"], auto_mode: ["refresh-circle"],
  monitoring: ["graph-up", "chart"], bar_chart: ["chart-2"], data_usage: ["pie-chart-2"], scatter_plot: ["chart"],
  menu_book: ["book"], logout: ["logout-2"], login: ["login-2"], input: ["login-2"], output: ["logout-2"],
  local_fire_department: ["fire"], filter_alt_off: ["filter"], desktop_windows: ["monitor"], monitor: ["monitor"], deployed_code: ["box"],
  cookie: ["cookie"], computer: ["laptop"], brush: ["paint-roller", "palette"], account_tree: ["structure"], tag: ["tag"], storefront: ["shop"], star: ["star"],
  speed: ["speedometer-max", "speedometer-middle"], settings: ["settings"], send: ["plain"], science: ["test-tube"], route: ["route"], restaurant: ["chef-hat"],
  qr_code_scanner: ["qr-code"], picture_as_pdf: ["file-text"], person: ["user"], face: ["smile-circle"], account_circle: ["user-circle"],
  menu: ["hamburger-menu"], groups: ["users-group-rounded"], group: ["users-group-rounded"], group_work: ["users-group-two-rounded"],
  grid_view: ["widget"], dashboard: ["widget-2"], gavel: ["gavel"], flutter_dash: ["ghost-smile", "ghost"], flight: ["plain-2", "plane"],
  explicit: ["shield-warning", "danger-square"], diamond: ["diamond"], devices: ["devices"], checklist: ["checklist-minimalistic", "checklist"],
  change_history: ["triangle", "diamond"], cast: ["tv"], business: ["buildings-2"], attach_file: ["paperclip"], anchor: ["anchor"], air: ["wind"],
  account_balance: ["buildings-3", "bank"],
};

const has = (n) => collection.icons[`${n}-linear`] && collection.icons[`${n}-bold-duotone`];
const missing = [];
const bodies = {};
const names = {};
for (const [material, candidates] of Object.entries(MAP)) {
  const pick = candidates.find(has);
  if (!pick) { missing.push(`${material} -> ${candidates.join(" | ")}`); continue; }
  names[material] = pick;
  bodies[pick] ??= { l: collection.icons[`${pick}-linear`].body, d: collection.icons[`${pick}-bold-duotone`].body };
}
if (missing.length) { console.error("No Solar icon found for:\n  " + missing.join("\n  ")); process.exit(1); }

const out = `// GENERATED by scripts/gen-solar-icons.mjs from @iconify-json/solar. Do not edit by hand.
// Solar icons by 480 Design, CC BY 4.0.
export const SOLAR_NAME = ${JSON.stringify(names)};
export const SOLAR_BODY = ${JSON.stringify(bodies)};
`;
const target = "src/shared/icons/solarIcons.js";
if (process.argv.includes("--check")) {
  if (!existsSync(target) || readFileSync(target, "utf8") !== out) { console.error(`${target} is out of date: run npm run gen:icons`); process.exit(1); }
  console.log(`${target} is up to date (${Object.keys(names).length} names, ${Object.keys(bodies).length} glyphs)`);
} else {
  writeFileSync(target, out);
  console.log(`wrote ${target}: ${Object.keys(names).length} names -> ${Object.keys(bodies).length} glyphs, ${(out.length / 1024).toFixed(0)} KB`);
}
