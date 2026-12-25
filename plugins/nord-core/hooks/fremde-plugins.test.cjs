#!/usr/bin/env node
// fremde-plugins.test.cjs -- every third-party plugin of the marketplace is pinned to one commit (`sha`).
// Without it `claude plugin update` takes whatever the foreign branch holds that day, hooks included (d-1195).
//
//   node fremde-plugins.test.cjs    -> "N plugins, M red", exit 1 when one is red
"use strict";
const { plugins } = require("../../../.claude-plugin/marketplace.json");

const loose = (p) => typeof p.source !== "string" && !/^[0-9a-f]{40}$/.test(p.source.sha || "");
const planted = [{ source: { url: "x" } }, { source: { url: "x", sha: "main" } }, { source: "./plugins/x" }, { source: { url: "x", sha: "a".repeat(40) } }];
if (planted.map(loose).join() !== "true,true,false,false") { console.log("RED  the check misses a planted loose plugin"); process.exit(1); }

const foreign = plugins.filter((p) => typeof p.source !== "string");
const red = foreign.filter(loose);
for (const p of foreign) console.log(`${red.includes(p) ? "RED " : "ok  "} ${p.name} ${p.source.sha || "without sha"}`);
console.log(`${foreign.length} plugins, ${red.length} red`);
process.exit(red.length ? 1 : 0);
