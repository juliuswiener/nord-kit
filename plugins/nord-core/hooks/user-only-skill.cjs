// Is `name` a skill of this plugin that only the user may start (`disable-model-invocation: true`)? Claude Code
// refuses a model's call to it, so a skill hint has to address the user instead.
"use strict";

const fs = require("fs");
const path = require("path");

module.exports = (name) => {
  try {
    const front = fs.readFileSync(path.join(__dirname, "..", "skills", name, "SKILL.md"), "utf8").split("\n---")[0];
    return /^disable-model-invocation:\s*true\b/m.test(front); // two skills carry a comment behind it
  } catch { return false; }
};
