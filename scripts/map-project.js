import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const {
  GITHUB_API_KEY,
  GITHUB_OWNER,
  GITHUB_PROJECT_ID,
  GITHUB_REPO,
} = process.env;

if (!GITHUB_API_KEY || !GITHUB_OWNER || !GITHUB_PROJECT_ID) {
  console.error(
    "Missing required env vars: GITHUB_API_KEY, GITHUB_OWNER, GITHUB_PROJECT_ID",
  );
  process.exit(1);
}

const projectNumber = Number(GITHUB_PROJECT_ID);
if (!Number.isInteger(projectNumber) || projectNumber <= 0) {
  console.error(`Invalid GITHUB_PROJECT_ID: ${GITHUB_PROJECT_ID}`);
  process.exit(1);
}

const GRAPHQL_URL = "https://api.github.com/graphql";

async function graphql(query, variables = {}) {
  const res = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GITHUB_API_KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "catch-project-mapper",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${text}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors, null, 2)}`);
  }
  return json.data;
}

const PROJECT_META_QUERY = `
  query($owner: String!, $number: Int!) {
    user(login: $owner) {
      projectV2(number: $number) {
        id
        number
        title
        url
        public
        closed
        shortDescription
        items {
          totalCount
        }
        fields(first: 100) {
          nodes {
            __typename
            ... on ProjectV2FieldCommon {
              id
              name
              dataType
            }
            ... on ProjectV2SingleSelectField {
              options {
                id
                name
                color
                description
              }
            }
            ... on ProjectV2MultiSelectField {
              multiSelectOptions {
                id
                name
                color
                description
              }
            }
            ... on ProjectV2IterationField {
              configuration {
                duration
                startDay
                iterations {
                  id
                  title
                  startDate
                  duration
                }
                completedIterations {
                  id
                  title
                  startDate
                  duration
                }
              }
            }
          }
        }
        views(first: 50) {
          nodes {
            id
            name
            number
            layout
            filter
            groupByFields(first: 10) {
              nodes {
                ... on ProjectV2FieldCommon {
                  name
                }
              }
            }
            sortByFields(first: 10) {
              nodes {
                direction
                field {
                  ... on ProjectV2FieldCommon {
                    name
                  }
                }
              }
            }
            visibleFields(first: 50) {
              nodes {
                ... on ProjectV2FieldCommon {
                  name
                }
              }
            }
          }
        }
      }
    }
  }
`;

const PROJECT_ITEMS_QUERY = `
  query($owner: String!, $number: Int!, $after: String) {
    user(login: $owner) {
      projectV2(number: $number) {
        items(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            type
            isArchived
            content {
              __typename
              ... on Issue {
                number
                title
                state
                url
                repository {
                  nameWithOwner
                }
                labels(first: 50) {
                  nodes {
                    name
                    color
                    description
                  }
                }
              }
              ... on PullRequest {
                number
                title
                state
                url
                repository {
                  nameWithOwner
                }
                labels(first: 50) {
                  nodes {
                    name
                    color
                    description
                  }
                }
              }
              ... on DraftIssue {
                title
              }
            }
            fieldValues(first: 50) {
              nodes {
                __typename
                ... on ProjectV2ItemFieldTextValue {
                  text
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldNumberValue {
                  number
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldDateValue {
                  date
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldSingleSelectValue {
                  name
                  optionId
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldMultiSelectValue {
                  options {
                    id
                    name
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldIterationValue {
                  title
                  iterationId
                  startDate
                  duration
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldLabelValue {
                  labels(first: 50) {
                    nodes {
                      name
                      color
                    }
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldRepositoryValue {
                  repository {
                    nameWithOwner
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldUserValue {
                  users(first: 20) {
                    nodes {
                      login
                    }
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldMilestoneValue {
                  milestone {
                    title
                    state
                  }
                  field {
                    ... on ProjectV2FieldCommon {
                      id
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

async function fetchAllItems() {
  const items = [];
  let after = null;
  let page = 0;

  while (true) {
    page += 1;
    const data = await graphql(PROJECT_ITEMS_QUERY, {
      owner: GITHUB_OWNER,
      number: projectNumber,
      after,
    });
    const conn = data.user.projectV2.items;
    items.push(...conn.nodes);
    console.log(`Fetched page ${page}: ${items.length} items`);
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }

  return items;
}

function increment(map, key, by = 1) {
  map.set(key, (map.get(key) ?? 0) + by);
}

function sortEntriesDesc(map) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
}

function escapeMd(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function formatFieldValue(fv) {
  switch (fv.__typename) {
    case "ProjectV2ItemFieldTextValue":
      return fv.text ?? "";
    case "ProjectV2ItemFieldNumberValue":
      return fv.number !== null && fv.number !== undefined ? String(fv.number) : "";
    case "ProjectV2ItemFieldDateValue":
      return fv.date ?? "";
    case "ProjectV2ItemFieldSingleSelectValue":
      return fv.name ?? "";
    case "ProjectV2ItemFieldMultiSelectValue":
      return (fv.options ?? []).map((o) => o.name);
    case "ProjectV2ItemFieldIterationValue":
      return fv.title ?? "";
    case "ProjectV2ItemFieldLabelValue":
      return (fv.labels?.nodes ?? []).map((l) => l.name);
    case "ProjectV2ItemFieldRepositoryValue":
      return fv.repository?.nameWithOwner ?? "";
    case "ProjectV2ItemFieldUserValue":
      return (fv.users?.nodes ?? []).map((u) => u.login);
    case "ProjectV2ItemFieldMilestoneValue":
      return fv.milestone?.title ?? "";
    default:
      return null;
  }
}

function buildMarkdown(project, items) {
  const lines = [];
  const totalItems = items.length;

  const typeCounts = new Map();
  const stateCounts = new Map();
  const repoCounts = new Map();
  const labelMeta = new Map();
  const labelCounts = new Map();
  let archivedCount = 0;

  // fieldId -> { counts: Map<string, number>, itemsWithValue: number, samples: Set<string> }
  const fieldStats = new Map();
  for (const field of project.fields.nodes) {
    fieldStats.set(field.id, {
      counts: new Map(),
      itemsWithValue: 0,
      samples: new Set(),
    });
  }

  for (const item of items) {
    increment(typeCounts, item.type);
    if (item.isArchived) archivedCount += 1;

    if (item.content?.state) {
      increment(stateCounts, item.content.state);
    }
    if (item.content?.repository?.nameWithOwner) {
      increment(repoCounts, item.content.repository.nameWithOwner);
    }
    for (const label of item.content?.labels?.nodes ?? []) {
      increment(labelCounts, label.name);
      if (!labelMeta.has(label.name)) {
        labelMeta.set(label.name, label);
      }
    }

    const seenFieldsOnItem = new Set();
    for (const fv of item.fieldValues.nodes) {
      const fieldId = fv.field?.id;
      if (!fieldId || !fieldStats.has(fieldId)) continue;
      const stat = fieldStats.get(fieldId);
      const val = formatFieldValue(fv);
      if (val === null) continue;

      if (Array.isArray(val)) {
        if (val.length > 0 && !seenFieldsOnItem.has(fieldId)) {
          stat.itemsWithValue += 1;
          seenFieldsOnItem.add(fieldId);
        }
        for (const entry of val) {
          increment(stat.counts, entry);
          if (stat.samples.size < 10) stat.samples.add(entry);
        }
      } else if (val !== "") {
        if (!seenFieldsOnItem.has(fieldId)) {
          stat.itemsWithValue += 1;
          seenFieldsOnItem.add(fieldId);
        }
        increment(stat.counts, val);
        if (stat.samples.size < 10) stat.samples.add(val);
      }
    }
  }

  lines.push(`# GitHub Project Taxonomy: ${project.title}`);
  lines.push("");
  lines.push(`Generated by \`node --env-file=.env scripts/map-project.js\` on ${new Date().toISOString()}.`);
  lines.push("");

  lines.push("## 1. Project Overview");
  lines.push("");
  lines.push("| Property | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Title | ${escapeMd(project.title)} |`);
  lines.push(`| Project Number | \`${project.number}\` |`);
  lines.push(`| Project Node ID | \`${project.id}\` |`);
  lines.push(`| URL | ${project.url} |`);
  lines.push(`| Owner | \`${GITHUB_OWNER}\` |`);
  if (GITHUB_REPO) {
    lines.push(`| Configured Repo | \`${GITHUB_OWNER}/${GITHUB_REPO}\` |`);
  }
  lines.push(`| Public | \`${project.public}\` |`);
  lines.push(`| Closed | \`${project.closed}\` |`);
  lines.push(`| Total Items | ${totalItems} (${archivedCount} archived) |`);
  if (project.shortDescription) {
    lines.push(`| Short Description | ${escapeMd(project.shortDescription)} |`);
  }
  lines.push("");

  lines.push("## 2. Item Breakdown");
  lines.push("");
  lines.push("### By Item Type");
  lines.push("");
  lines.push("| Type | Count |");
  lines.push("| --- | ---: |");
  for (const [type, count] of sortEntriesDesc(typeCounts)) {
    lines.push(`| \`${type}\` | ${count} |`);
  }
  lines.push("");

  if (stateCounts.size > 0) {
    lines.push("### By Issue / PR State");
    lines.push("");
    lines.push("| State | Count |");
    lines.push("| --- | ---: |");
    for (const [state, count] of sortEntriesDesc(stateCounts)) {
      lines.push(`| \`${state}\` | ${count} |`);
    }
    lines.push("");
  }

  if (repoCounts.size > 0) {
    lines.push("### By Repository");
    lines.push("");
    lines.push("| Repository | Count |");
    lines.push("| --- | ---: |");
    for (const [repo, count] of sortEntriesDesc(repoCounts)) {
      lines.push(`| \`${repo}\` | ${count} |`);
    }
    lines.push("");
  }

  lines.push("## 3. Project Fields & Values");
  lines.push("");
  lines.push("| Field | Data Type | Field ID | Populated Items | Unset |");
  lines.push("| --- | --- | --- | ---: | ---: |");
  for (const field of project.fields.nodes) {
    const stat = fieldStats.get(field.id);
    const populated = stat.itemsWithValue;
    const unset = totalItems - populated;
    lines.push(
      `| **${escapeMd(field.name)}** | \`${field.dataType}\` | \`${field.id}\` | ${populated} | ${unset} |`,
    );
  }
  lines.push("");

  for (const field of project.fields.nodes) {
    const stat = fieldStats.get(field.id);
    const populated = stat.itemsWithValue;
    const unset = totalItems - populated;

    lines.push(`### ${field.name} (\`${field.dataType}\`)`);
    lines.push("");
    lines.push(`- **Field ID:** \`${field.id}\``);
    lines.push(`- **Populated:** ${populated} / ${totalItems} (${unset} unset)`);
    lines.push("");

    if (field.__typename === "ProjectV2SingleSelectField") {
      lines.push("| Option | Color | Option ID | Description | Item Count |");
      lines.push("| --- | --- | --- | --- | ---: |");
      for (const opt of field.options) {
        const count = stat.counts.get(opt.name) ?? 0;
        lines.push(
          `| ${escapeMd(opt.name)} | \`${opt.color}\` | \`${opt.id}\` | ${escapeMd(opt.description || "—")} | ${count} |`,
        );
      }
      lines.push(`| *(unset)* | — | — | — | ${unset} |`);
      lines.push("");
    } else if (field.__typename === "ProjectV2MultiSelectField") {
      lines.push("| Option | Color | Option ID | Description | Item Count |");
      lines.push("| --- | --- | --- | --- | ---: |");
      for (const opt of field.multiSelectOptions ?? []) {
        const count = stat.counts.get(opt.name) ?? 0;
        lines.push(
          `| ${escapeMd(opt.name)} | \`${opt.color}\` | \`${opt.id}\` | ${escapeMd(opt.description || "—")} | ${count} |`,
        );
      }
      lines.push(`| *(unset)* | — | — | — | ${unset} |`);
      lines.push("");
    } else if (field.__typename === "ProjectV2IterationField") {
      const allIterations = [
        ...(field.configuration?.iterations ?? []).map((it) => ({ ...it, status: "active" })),
        ...(field.configuration?.completedIterations ?? []).map((it) => ({
          ...it,
          status: "completed",
        })),
      ];
      if (allIterations.length > 0) {
        lines.push("| Iteration | Status | Start Date | Duration (days) | Iteration ID | Item Count |");
        lines.push("| --- | --- | --- | ---: | --- | ---: |");
        for (const it of allIterations) {
          const count = stat.counts.get(it.title) ?? 0;
          lines.push(
            `| ${escapeMd(it.title)} | \`${it.status}\` | ${it.startDate} | ${it.duration} | \`${it.id}\` | ${count} |`,
          );
        }
        lines.push("");
      }
    } else if (stat.counts.size > 0) {
      const entries = sortEntriesDesc(stat.counts);
      const maxRows = 30;
      const shown = entries.slice(0, maxRows);
      lines.push(`Distinct values (${entries.length} total${entries.length > maxRows ? `, showing top ${maxRows}` : ""}):`);
      lines.push("");
      lines.push("| Value | Item Count |");
      lines.push("| --- | ---: |");
      for (const [val, count] of shown) {
        lines.push(`| ${escapeMd(val)} | ${count} |`);
      }
      lines.push("");
    }
  }

  if (project.views?.nodes?.length) {
    lines.push("## 4. Project Views");
    lines.push("");
    lines.push("| # | View Name | Layout | Group By | Sort By | Filter |");
    lines.push("| ---: | --- | --- | --- | --- | --- |");
    for (const view of project.views.nodes) {
      const groupBy = (view.groupByFields?.nodes ?? []).map((f) => f.name).join(", ") || "—";
      const sortBy =
        (view.sortByFields?.nodes ?? [])
          .map((s) => `${s.field?.name ?? "?"} (${s.direction})`)
          .join(", ") || "—";
      lines.push(
        `| ${view.number} | ${escapeMd(view.name)} | \`${view.layout}\` | ${escapeMd(groupBy)} | ${escapeMd(sortBy)} | ${view.filter ? `\`${escapeMd(view.filter)}\`` : "—"} |`,
      );
    }
    lines.push("");
  }

  if (labelCounts.size > 0) {
    lines.push("## 5. Issue / PR Labels Used in Project");
    lines.push("");
    lines.push("| Label | Color | Description | Item Count |");
    lines.push("| --- | --- | --- | ---: |");
    for (const [name, count] of sortEntriesDesc(labelCounts)) {
      const meta = labelMeta.get(name);
      lines.push(
        `| \`${escapeMd(name)}\` | \`#${meta?.color ?? ""}\` | ${escapeMd(meta?.description || "—")} | ${count} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

async function main() {
  console.log(`Mapping GitHub Project #${projectNumber} for owner ${GITHUB_OWNER}...`);
  const metaData = await graphql(PROJECT_META_QUERY, {
    owner: GITHUB_OWNER,
    number: projectNumber,
  });

  const project = metaData.user?.projectV2;
  if (!project) {
    throw new Error(`Project #${projectNumber} not found for user ${GITHUB_OWNER}`);
  }

  const items = await fetchAllItems();
  const markdown = buildMarkdown(project, items);

  const outPath = resolve("docs/01-mapping-project.md");
  writeFileSync(outPath, markdown, "utf8");
  console.log(`Wrote taxonomy to ${outPath} (${items.length} items, ${project.fields.nodes.length} fields).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
