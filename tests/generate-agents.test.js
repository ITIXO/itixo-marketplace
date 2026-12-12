"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const {
  CLAUDE_TOOLS,
  COPILOT_TOOLS,
  PROVIDERS,
  collectStaleness,
  compareOutputs,
  expectedOutputs,
  parseBaseAgent,
  readBaseAgents,
  renderClaude,
  renderCodex,
  renderCopilot,
  tomlGeneratedMarker,
} = require("../scripts/generate-agents.js");

const ROLE_NAMES = [
  "itixo-builder",
  "itixo-docs-updater",
  "itixo-github-issues",
  "itixo-investigator",
  "itixo-junior-builder",
  "itixo-planner",
  "itixo-reviewer",
  "itixo-security-reviewer",
  "itixo-tester",
];

const CAPABILITIES_BY_ROLE = {
  "itixo-builder": ["read", "edit", "write", "grep", "glob", "bash", "skill"],
  "itixo-docs-updater": ["read", "edit", "write", "grep", "glob", "bash", "skill"],
  "itixo-github-issues": ["read", "grep", "glob", "bash", "skill", "github"],
  "itixo-investigator": ["read", "grep", "glob", "bash"],
  "itixo-junior-builder": ["read", "edit", "write", "grep", "glob", "bash", "skill"],
  "itixo-planner": ["read", "grep", "glob", "bash"],
  "itixo-reviewer": ["read", "grep", "bash"],
  "itixo-security-reviewer": ["read", "grep", "bash", "github"],
  "itixo-tester": ["read", "edit", "write", "grep", "glob", "bash", "skill"],
};

const CONTRACT_HEADINGS = [
  "Role",
  "Required input",
  "Responsibilities",
  "Workflow",
  "Tool boundaries",
  "Refusals and escalation",
  "Output contract",
];

const ROLE_SENTINELS = {
  "itixo-builder": ["Refuse vague scope", "destructive Git actions", "push or release actions"],
  "itixo-docs-updater": ["Refuse code, configuration, or test edits", "unsupported claims"],
  "itixo-github-issues": ["Use GitHub connector or MCP first", "Never implement work or mutate repository files", "unverifiable type, label, or hierarchy evidence"],
  "itixo-investigator": ["Never edit or write files", "mutating shell commands", "Refuse edits, fixes, design, test work"],
  "itixo-junior-builder": ["do not debug, do not retry, do not commit", "Scaffolding is exempt"],
  "itixo-planner": [
    "Never run commands except that end-of-run cleanup, edit or write files",
    "Refuse implementation, edits, commands except the end-of-run cleanup below, and assumptions",
  ],
  "itixo-reviewer": ["Never edit files, execute tests, run mutating Git commands", "Refuse edits, test execution, mutating Git operations"],
  "itixo-security-reviewer": [
    "Never edit, fix, or delegate work.",
    "Report only evidence-backed, actionable security findings. Suppress low-confidence concerns.",
    "Redact secrets, tokens, credentials, and sensitive payloads from all output.",
    "Never install dependencies, mutate files or repository state, run untrusted lifecycle commands, trigger external actions, expose secrets, edit or fix code, or delegate work.",
    "An open PR context is required for publishing.",
    "Without an open PR context, return findings or a clean result only to orchestrator.",
    "An open PR context is required for a review submission.",
    "Without an open PR context, return the review disposition only to orchestrator.",
    "May submit neutral review comments or request changes only in an authorized open PR context.",
    "Never trigger workflows.",
    "Authorized GitHub review submissions in an open PR context are the sole external write exception.",
  ],
  "itixo-tester": ["without changing production behavior", "Refuse production edits", "never change production code to make tests pass"],
};

const MODEL_FOOTER = "- Last line of every final report: `model: <exact model identifier you run on, from your environment context>`. If identifier is not available, write `model: unknown`.";

function contractBody(text) {
  return text.replace(/^---\n[\s\S]*?\n---\n(?:\n)?/, "").replace(/\n<!-- Generated[\s\S]*?-->\n?$/, "").replace(/^# Itixo-managed[\s\S]*?developer_instructions = \"\"\"\n/, "").replace(/\n\"\"\"\n?$/, "");
}

function capabilityBoundaryPattern(capability) {
  return capability === "skill" ? /caveman:caveman-commit|prescribed skills/i : new RegExp(`\\b${capability}\\b`, "i");
}

function withTemporaryDirectory(callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "itixo-agents-"));
  try {
    return callback(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function makeGeneratorRepository(directory) {
  const repository = path.join(directory, "catalog-repository");
  for (const relativePath of ["base", "scripts", "plugins"]) {
    fs.cpSync(path.join(ROOT, relativePath), path.join(repository, relativePath), { recursive: true });
  }
  return repository;
}

function generatedOutputSnapshot(repository) {
  const files = [
    ["plugins", "claude", "itixo", "agents"],
    ["plugins", "codex", "itixo", "templates", "agents"],
    ["plugins", "copilot", "itixo", "agents"],
  ].flatMap((segments) => {
    const directory = path.join(repository, ...segments);
    return fs.readdirSync(directory)
      .filter((name) => name.endsWith(".md") || name.endsWith(".toml"))
      .map((name) => path.join(directory, name));
  });
  return new Map(files.map((file) => [file, fs.readFileSync(file, "utf8")]));
}

function readFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "Claude agent must have YAML frontmatter");
  return Object.fromEntries(
    match[1].split("\n").map((line) => {
      const separator = line.indexOf(": ");
      return [line.slice(0, separator), line.slice(separator + 2)];
    }),
  );
}

test("parses canonical metadata and normalizes line endings", () => {
  const agent = parseBaseAgent(
    [
      "---",
      "tier: cheap",
      "description: Looks things up.",
      "capabilities: [read, grep]",
      "---",
      "",
      "Canonical body.",
      "",
    ].join("\r\n"),
    "fixture.md",
  );

  assert.deepEqual(agent, {
    tier: "cheap",
    description: "Looks things up.",
    capabilities: ["read", "grep"],
    body: "Canonical body.",
  });
});

test("rejects malformed canonical agent sources", () => {
  const valid = [
    "---",
    "tier: cheap",
    "description: Looks things up.",
    "capabilities: [read, grep]",
    "---",
    "",
    "Canonical body.",
  ];
  const cases = [
    { source: "body only", expected: "expected YAML frontmatter" },
    {
      source: valid.map((line) => line.replace("tier: cheap", "tier: cheap\ntier: mid")).join("\n"),
      expected: "duplicate 'tier'",
    },
    {
      source: valid.filter((line) => !line.startsWith("description:")).join("\n"),
      expected: "missing 'description'",
    },
    { source: valid.join("\n").replace("tier: cheap", "tier: unknown"), expected: "unsupported tier" },
    {
      source: valid.join("\n").replace("capabilities: [read, grep]", "capabilities: read, grep"),
      expected: "capabilities must use",
    },
    {
      source: valid.join("\n").replace("capabilities: [read, grep]", "capabilities: []"),
      expected: "capabilities cannot be empty",
    },
    {
      source: valid.join("\n").replace("capabilities: [read, grep]", "capabilities: [read, fly]"),
      expected: "unsupported capability 'fly'",
    },
    {
      source: valid.join("\n").replace("capabilities: [read, grep]", "capabilities: [read, read]"),
      expected: "capabilities must not repeat",
    },
    {
      source: `${valid.slice(0, 5).join("\n")}\n\n`,
      expected: "body cannot be empty",
    },
  ];

  for (const { source, expected } of cases) {
    assert.throws(() => parseBaseAgent(source, "invalid.md"), new RegExp(expected));
  }
});

test("renders every canonical role into Claude agents, Codex TOML templates, and Copilot agents", () => {
  const agents = readBaseAgents(ROOT);
  assert.deepEqual(agents.map(({ name }) => name), ROLE_NAMES);

  const outputs = expectedOutputs(agents, ROOT);
  assert.equal(outputs.length, 28); // 27 agents + Codex catalog copy

  for (const { provider, name, path: outputPath, content } of outputs) {
    assert.ok(fs.existsSync(outputPath), `${provider}/${name} output is missing`);
    assert.equal(fs.readFileSync(outputPath, "utf8"), content, `${provider}/${name} output is stale`);
  }
});

test("rejects invalid catalog tiers before modifying generated outputs", () => {
  withTemporaryDirectory((temporary) => {
    const cases = [
      {
        name: "missing Copilot security model",
        update(catalog) {
          delete catalog.providers.copilot.models.security;
        },
      },
      {
        name: "unsupported Codex cheap effort",
        update(catalog) {
          catalog.providers.codex.efforts.cheap = "ultra";
        },
      },
      {
        name: "Claude tier uses Codex-only alias",
        update(catalog) {
          catalog.providers.claude.models.mid = "sol";
        },
      },
      {
        name: "Codex tier uses Claude-only alias",
        update(catalog) {
          catalog.providers.codex.models.security = "opus";
        },
      },
      {
        name: "Codex tier uses pinned alias",
        update(catalog) {
          catalog.providers.codex.models.mid = "gpt6-sol";
        },
      },
    ];
    for (const scenario of cases) {
      const repository = makeGeneratorRepository(path.join(temporary, scenario.name));
      const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      scenario.update(catalog);
      fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
      const before = generatedOutputSnapshot(repository);

      const result = spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js")], {
        cwd: repository,
        encoding: "utf8",
      });

      assert.equal(result.status, 1, scenario.name);
      assert.match(result.stderr, /model catalog/i, scenario.name);
      assert.deepEqual(generatedOutputSnapshot(repository), before, scenario.name);
    }
  });
});

test("--check reports the Codex catalog copy stale when the base catalog changes", () => {
  withTemporaryDirectory((temporary) => {
    const repository = makeGeneratorRepository(temporary);
    const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    catalog.providers.codex.effortsByModel["gpt-6-extra"] = ["low"];
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

    const result = spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js"), "--check"], {
      cwd: repository,
      encoding: "utf8",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /stale:\n\s+plugins\/codex\/itixo\/scripts\/model-catalog\.json/);
  });
});

test("a Copilot-only base catalog change leaves the Codex catalog copy unchanged", () => {
  withTemporaryDirectory((temporary) => {
    const repository = makeGeneratorRepository(temporary);
    const copyPath = path.join(repository, "plugins", "codex", "itixo", "scripts", "model-catalog.json");
    const before = fs.readFileSync(copyPath, "utf8");
    assert.ok(!/"(claude|copilot)": \{/.test(before), "copy must contain only Codex entries");
    const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    catalog.aliases.extra = { providers: { copilot: { default: "extra-1", versions: ["extra-1"] } } };
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

    const run = (args) => spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js"), ...args], { cwd: repository, encoding: "utf8" });
    assert.equal(run([]).status, 0);
    assert.equal(fs.readFileSync(copyPath, "utf8"), before);
    assert.equal(run(["--check"]).status, 0);
  });
});

test("defaults Terra aliases to 6.1 while retaining Copilot Sonnet mid tier", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "base", "models", "model-catalog.json"), "utf8"));
  assert.equal(PROVIDERS.codex.models.mid, "gpt-6.1-terra");
  assert.equal(PROVIDERS.codex.efforts.mid, "medium");
  assert.equal(PROVIDERS.copilot.models.mid, "claude-sonnet-5");
  assert.equal(catalog.aliases.terra.providers.copilot.default, "gpt-6.1-terra");
  for (const provider of ["codex", "copilot"]) {
    assert.deepEqual(catalog.aliases.terra.providers[provider].versions, ["gpt-5.6-terra", "gpt-6.1-terra"]);
  }
});

test("defaults Astra to 6.3 while retaining earlier versions for both providers", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "base", "models", "model-catalog.json"), "utf8"));
  for (const provider of ["codex", "copilot"]) {
    const astra = catalog.aliases.astra.providers[provider];
    assert.equal(astra.default, "gpt-6.3-astra");
    assert.ok(astra.versions.includes("gpt-6.3-astra"));
    assert.ok(astra.versions.includes("gpt-6.2-astra"));
    assert.ok(astra.versions.includes("gpt-6-astra"));
  }
  assert.equal(PROVIDERS.codex.models.security, "gpt-6.3-astra");
  assert.equal(PROVIDERS.copilot.models.security, "claude-opus-5.5");
});

test("resolves shared aliases to each provider's concrete model ID", () => {
  withTemporaryDirectory((temporary) => {
    const repository = makeGeneratorRepository(temporary);
    const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    catalog.providers.copilot.models.mid = "sol";
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);

    const result = spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js")], {
      cwd: repository,
      encoding: "utf8",
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      fs.readFileSync(path.join(repository, "plugins", "copilot", "itixo", "agents", "itixo-builder.agent.md"), "utf8"),
      /^model: "gpt-6\.2-sol"$/m,
    );
    assert.match(
      fs.readFileSync(path.join(repository, "plugins", "claude", "itixo", "agents", "itixo-security-reviewer.md"), "utf8"),
      /^model: opus$/m,
    );
    assert.match(
      fs.readFileSync(path.join(repository, "plugins", "copilot", "itixo", "agents", "itixo-security-reviewer.agent.md"), "utf8"),
      /^model: "claude-opus-5\.5"$/m,
    );
  });
});

test("canonical roles keep structured, capability-scoped contracts", () => {
  const agents = readBaseAgents(ROOT);
  assert.deepEqual(agents.map(({ name }) => name), ROLE_NAMES);

  for (const { name, agent } of agents) {
    assert.deepEqual(agent.capabilities, CAPABILITIES_BY_ROLE[name], `${name}: capability order changed`);

    let previousHeading = -1;
    for (const heading of CONTRACT_HEADINGS) {
      const position = agent.body.indexOf(`## ${heading}`);
      assert.ok(position > previousHeading, `${name}: '${heading}' heading missing or out of order`);
      previousHeading = position;
    }

    const boundaries = agent.body.slice(
      agent.body.indexOf("## Tool boundaries"),
      agent.body.indexOf("## Refusals and escalation"),
    );
    for (const capability of agent.capabilities) {
      assert.match(boundaries, capabilityBoundaryPattern(capability), `${name}: '${capability}' missing from tool boundaries`);
    }
    for (const sentinel of ROLE_SENTINELS[name]) {
      assert.ok(agent.body.includes(sentinel), `${name}: missing contract sentinel '${sentinel}'`);
    }
    assert.equal(agent.body.trimEnd().split("\n").at(-1), MODEL_FOOTER, `${name}: model footer must be final nonblank line`);
  }

  const builder = agents.find(({ name }) => name === "itixo-builder").agent;
  assert.ok(builder.capabilities.includes("bash"));
  assert.doesNotMatch(builder.body, /\b(?:one|1)\s*(?:-|to)?\s*2\s*files?\b/i);

  const securityReviewer = agents.find(({ name }) => name === "itixo-security-reviewer").agent;
  assert.match(securityReviewer.body, /By default, review the current branch diff from its merge base, staged and unstaged changes, and relevant untracked files\./);
  assert.match(securityReviewer.body, /severity \(`Critical`, `High`, `Medium`, or `Low`\), confidence \(`high` or `medium`\), location, evidence, exploit path or impact, and remediation\./);
  assert.match(securityReviewer.body, /Submit each finding as an inline PR comment when it maps to a changed line; otherwise submit a general PR comment\./);
  assert.match(securityReviewer.body, /Request changes for unresolved Critical or High findings when the review surface supports it; otherwise use a comment, including for self-review\./);
  assert.match(securityReviewer.body, /Use a clean, neutral comment\./);
});

test("generated provider bodies retain canonical structured contracts", () => {
  for (const { name, agent } of readBaseAgents(ROOT)) {
    for (const rendered of [renderClaude(name, agent), renderCodex(name, agent)]) {
      const body = contractBody(rendered);
      for (const heading of CONTRACT_HEADINGS) assert.ok(body.includes(`## ${heading}`), `${name}: provider body missing '${heading}'`);
      assert.equal(body.trimEnd().split("\n").at(-1), MODEL_FOOTER, `${name}: provider model footer must be final nonblank line`);
    }
  }
});

test("renders provider model, TOML schema, and tool metadata from each tier", () => {
  for (const { name, agent } of readBaseAgents(ROOT)) {
    const claude = renderClaude(name, agent);
    const codex = renderCodex(name, agent);
    const frontmatter = readFrontmatter(claude);

    assert.equal(frontmatter.name, name);
    assert.equal(frontmatter.model, PROVIDERS.claude.models[agent.tier]);
    assert.equal(frontmatter.effort, { cheap: "medium", mid: "medium", security: "max" }[agent.tier]);
    assert.equal(
      frontmatter.tools,
      agent.capabilities.map((capability) => CLAUDE_TOOLS[capability]).join(", "),
    );
    assert.match(codex, new RegExp(`^${tomlGeneratedMarker(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.match(codex, new RegExp(`^name = ${JSON.stringify(name)}$`, "m"));
    assert.match(codex, new RegExp(`^description = ${JSON.stringify(agent.description)}$`, "m"));
    assert.match(codex, /^developer_instructions = """$/m);
    assert.match(codex, /\n"""\n$/);
    if (agent.tier === "orchestrator") {
      assert.doesNotMatch(codex, /^model(?:_reasoning_effort)? =/m);
    } else {
      assert.match(codex, new RegExp(`^model = ${JSON.stringify(PROVIDERS.codex.models[agent.tier])}$`, "m"));
      assert.match(codex, new RegExp(`^model_reasoning_effort = ${JSON.stringify(PROVIDERS.codex.efforts[agent.tier])}$`, "m"));
    }
  }

  const planner = readBaseAgents(ROOT).find(({ name }) => name === "itixo-planner");
  assert.equal(readFrontmatter(renderClaude("itixo-planner", planner.agent)).model, "inherit");
  assert.doesNotMatch(renderCodex("itixo-planner", planner.agent), /^model(?:_reasoning_effort)? =/m);

  const securityReviewer = readBaseAgents(ROOT).find(({ name }) => name === "itixo-security-reviewer");
  assert.equal(readFrontmatter(renderClaude("itixo-security-reviewer", securityReviewer.agent)).model, "opus");
  assert.equal(readFrontmatter(renderClaude("itixo-security-reviewer", securityReviewer.agent)).effort, "max");
  assert.match(renderCodex("itixo-security-reviewer", securityReviewer.agent), /^model = "gpt-6.3-astra"$/m);
  assert.match(renderCodex("itixo-security-reviewer", securityReviewer.agent), /^model_reasoning_effort = "max"$/m);
});

test("renderCopilot produces correct frontmatter for each tier", () => {
  for (const { name, agent } of readBaseAgents(ROOT)) {
    const copilot = renderCopilot(name, agent);
    // must have YAML frontmatter
    assert.match(copilot, /^---\n/);
    assert.match(copilot, /\n---\n/);
    // description required
    assert.match(copilot, /^description: /m);
    // tools required, JSON array format
    assert.match(copilot, /^tools: \[/m);
    // model: orchestrator omits, others present
    if (agent.tier === "orchestrator") {
      assert.doesNotMatch(copilot, /^model:/m);
    } else {
      assert.match(copilot, new RegExp(`^model: ${JSON.stringify(PROVIDERS.copilot.models[agent.tier])}$`, "m"));
    }
    if (agent.tier === "security") {
      assert.match(copilot, /^model: "claude-opus-5\.5"$/m);
      assert.doesNotMatch(copilot, /^effort:/m);
      assert.doesNotMatch(copilot, /^model_reasoning_effort:/m);
    }
    // generated marker present
    assert.ok(copilot.includes(`<!-- Generated from base/agents/${name}.md by scripts/generate-agents.js. Do not edit. -->`));
    // output path uses .agent.md extension
    const outputs = expectedOutputs([{ name, agent }], "/tmp/root");
    const copilotOutput = outputs.find((o) => o.provider === "copilot");
    assert.ok(copilotOutput.path.replace(/\\/g, "/").includes("copilot/itixo/agents/"));
    assert.ok(copilotOutput.path.endsWith(`${name}.agent.md`));
  }
});

test("renderCopilot deduplicates tools mapping to the same alias", () => {
  // grep and glob both map to "search"; write maps to "edit" — each must appear once
  const agent = parseBaseAgent([
    "---",
    "tier: mid",
    "description: Dedup test.",
    "capabilities: [read, edit, write, grep, glob, bash]",
    "---",
    "",
    "Body.",
  ].join("\n"));
  const copilot = renderCopilot("itixo-builder", agent);
  const toolsLine = copilot.match(/^tools: \[(.+)\]$/m)?.[1] ?? "";
  const tools = toolsLine.split(", ").map((t) => t.replace(/"/g, ""));
  assert.deepEqual(tools, ["read", "edit", "search", "execute"]);
});

test("renderCopilot drops null-mapped capabilities (skill)", () => {
  const agent = parseBaseAgent([
    "---",
    "tier: mid",
    "description: Skill drop test.",
    "capabilities: [read, skill]",
    "---",
    "",
    "Body.",
  ].join("\n"));
  const copilot = renderCopilot("itixo-tester", agent);
  assert.doesNotMatch(copilot, /\bnull\b/);
  assert.match(copilot, /^tools: \["read"\]$/m);
});

test("escapes TOML multiline instructions safely", () => {
  const agent = parseBaseAgent([
    "---",
    "tier: cheap",
    "description: Quote and slash.",
    "capabilities: [read]",
    "---",
    "",
    "Say \"\"\" then use C:\\\\work.",
  ].join("\n"));
  const codex = renderCodex("itixo-investigator", agent);

  assert.ok(codex.includes(String.raw`Say \"\"\" then use C:\\\\work.`));
});

test("comparison detects stale, missing, and orphan outputs", () => {
  const expected = [
    { path: "/tmp/claude/agent.md", content: "expected Claude" },
    { path: "/tmp/codex/agent.md", content: "expected Codex" },
  ];
  const actual = [
    { path: "/tmp/claude/agent.md", content: "stale Claude" },
    { path: "/tmp/orphan.md", content: "orphan" },
  ];

  assert.deepEqual(compareOutputs(expected, actual), {
    missing: ["/tmp/codex/agent.md"],
    stale: ["/tmp/claude/agent.md"],
    orphan: ["/tmp/orphan.md"],
  });
});

test("filesystem freshness check reports stale, missing, and orphan provider files", () => {
  withTemporaryDirectory((root) => {
    const agents = [
      {
        name: "itixo-investigator",
        agent: parseBaseAgent(
          [
            "---",
            "tier: cheap",
            "description: Read-only code locator.",
            "capabilities: [read]",
            "---",
            "",
            "Find code.",
          ].join("\n"),
        ),
      },
    ];
    const outputs = expectedOutputs(agents, root);
    const claudePath = path.join(root, "plugins/claude/itixo/agents/itixo-investigator.md");
    const orphanPath = path.join(root, "plugins/codex/itixo/templates/agents/orphan.toml");
    const obsoletePath = path.join(root, "plugins/codex/itixo/agents/itixo-investigator.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
    fs.mkdirSync(path.dirname(obsoletePath), { recursive: true });
    fs.writeFileSync(claudePath, "stale", "utf8");
    fs.writeFileSync(orphanPath, "orphan", "utf8");
    fs.writeFileSync(obsoletePath, "obsolete", "utf8");

    const normalizePaths = (s) => {
      const norm = (arr) => arr.map((p) => p.replace(/\\/g, "/"));
      return { missing: norm(s.missing), stale: norm(s.stale), orphan: norm(s.orphan) };
    };
    assert.deepEqual(normalizePaths(collectStaleness(outputs, root)), {
      missing: [
        "plugins/codex/itixo/scripts/model-catalog.json",
        "plugins/codex/itixo/templates/agents/itixo-investigator.toml",
        "plugins/copilot/itixo/agents/itixo-investigator.agent.md",
      ],
      stale: ["plugins/claude/itixo/agents/itixo-investigator.md"],
      orphan: [
        "plugins/codex/itixo/agents/itixo-investigator.md",
        "plugins/codex/itixo/templates/agents/orphan.toml",
      ],
    });
  });
});


test("generates explicit Haiku versions while retaining the provider-aware default", () => {
  for (const model of ["haiku", "claude-haiku-4-5", "claude-haiku-5-5"]) {
    withTemporaryDirectory((temporary) => {
      const repository = makeGeneratorRepository(temporary);
      const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      assert.ok(catalog.aliases.haiku.providers.claude.versions.includes(model));
      catalog.aliases.haiku.providers.claude.default = model;
      fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
      const result = spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js")], {
        cwd: repository,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      const agent = fs.readFileSync(path.join(repository, "plugins", "claude", "itixo", "agents", "itixo-investigator.md"), "utf8");
      assert.ok(agent.includes(`\nmodel: ${model}\n`));
    });
  }
});


test("generates Copilot Haiku 5.5 and retains Haiku 4.5 pinning", () => {
  for (const model of ["claude-haiku-5.5", "claude-haiku-4.5"]) {
    withTemporaryDirectory((temporary) => {
      const repository = makeGeneratorRepository(temporary);
      const catalogPath = path.join(repository, "base", "models", "model-catalog.json");
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      assert.equal(catalog.aliases.haiku.providers.copilot.default, "claude-haiku-5.5");
      assert.ok(catalog.aliases.haiku.providers.copilot.versions.includes(model));
      catalog.aliases.haiku.providers.copilot.default = model;
      fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
      const result = spawnSync(process.execPath, [path.join(repository, "scripts", "generate-agents.js")], {
        cwd: repository,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      for (const name of ["itixo-investigator", "itixo-junior-builder", "itixo-docs-updater"]) {
        const agent = fs.readFileSync(path.join(repository, "plugins", "copilot", "itixo", "agents", `${name}.agent.md`), "utf8");
        assert.ok(agent.includes(`\nmodel: "${model}"\n`));
      }
    });
  }
});
