/**
 * Syncs repository labels, visibility, and project repository link from the
 * READ-ONLY production repo/project into the DEV repo/project configured in .env.
 *
 * Usage:
 *   node --env-file=.env scripts/sync-dev-env.js
 *
 * Safety:
 *   Production repo and project are strictly READ-ONLY. Every mutation asserts
 *   that target IDs differ from production IDs.
 */

const {
  GITHUB_API_KEY,
  GITHUB_OWNER,
  GITHUB_REPO,
  GITHUB_PROJECT_ID,
  GITHUB_READONLY_PROD_REPO,
  GITHUB_READONLY_PROD_PROJECT_ID,
} = process.env;

if (
  !GITHUB_API_KEY ||
  !GITHUB_OWNER ||
  !GITHUB_REPO ||
  !GITHUB_PROJECT_ID ||
  !GITHUB_READONLY_PROD_REPO ||
  !GITHUB_READONLY_PROD_PROJECT_ID
) {
  console.error("Missing required env vars in .env");
  process.exit(1);
}

const devProjectNumber = Number(GITHUB_PROJECT_ID);
const prodProjectNumber = Number(GITHUB_READONLY_PROD_PROJECT_ID);

if (GITHUB_REPO === GITHUB_READONLY_PROD_REPO) {
  console.error("SAFETY ABORT: GITHUB_REPO matches GITHUB_READONLY_PROD_REPO.");
  process.exit(1);
}
if (devProjectNumber === prodProjectNumber) {
  console.error("SAFETY ABORT: GITHUB_PROJECT_ID matches GITHUB_READONLY_PROD_PROJECT_ID.");
  process.exit(1);
}

const GRAPHQL_URL = "https://api.github.com/graphql";

async function graphql(query, variables = {}) {
  const res = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GITHUB_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors, null, 2)}`);
  }
  return json.data;
}

const READ_STATE_QUERY = `
  query($owner: String!, $devRepo: String!, $prodRepo: String!, $devProj: Int!, $prodProj: Int!) {
    devRepo: repository(owner: $owner, name: $devRepo) {
      id name isPrivate hasIssuesEnabled
      labels(first: 100) { nodes { id name color description } }
    }
    prodRepo: repository(owner: $owner, name: $prodRepo) {
      id name isPrivate hasIssuesEnabled
      labels(first: 100) { nodes { id name color description } }
    }
    user(login: $owner) {
      devProj: projectV2(number: $devProj) {
        id title shortDescription
        repositories(first: 20) { nodes { id nameWithOwner } }
      }
      prodProj: projectV2(number: $prodProj) {
        id title shortDescription
        repositories(first: 20) { nodes { id nameWithOwner } }
      }
    }
  }
`;

const CREATE_LABEL_MUTATION = `
  mutation($repositoryId: ID!, $name: String!, $color: String!, $description: String) {
    createLabel(input: {
      repositoryId: $repositoryId
      name: $name
      color: $color
      description: $description
    }) {
      label { id name color description }
    }
  }
`;

const UPDATE_LABEL_MUTATION = `
  mutation($id: ID!, $color: String!, $description: String) {
    updateLabel(input: {
      id: $id
      color: $color
      description: $description
    }) {
      label { id name color description }
    }
  }
`;

const DELETE_LABEL_MUTATION = `
  mutation($id: ID!) {
    deleteLabel(input: { id: $id }) {
      clientMutationId
    }
  }
`;

const LINK_REPO_MUTATION = `
  mutation($projectId: ID!, $repositoryId: ID!) {
    linkProjectV2ToRepository(input: {
      projectId: $projectId
      repositoryId: $repositoryId
    }) {
      repository { nameWithOwner }
    }
  }
`;

const UPDATE_PROJECT_MUTATION = `
  mutation($projectId: ID!, $shortDescription: String!) {
    updateProjectV2(input: {
      projectId: $projectId
      shortDescription: $shortDescription
    }) {
      projectV2 { id title shortDescription }
    }
  }
`;

async function main() {
  console.log(
    `Reading PROD (${GITHUB_OWNER}/${GITHUB_READONLY_PROD_REPO}, #${prodProjectNumber}) -> syncing into DEV (${GITHUB_OWNER}/${GITHUB_REPO}, #${devProjectNumber})`,
  );

  const data = await graphql(READ_STATE_QUERY, {
    owner: GITHUB_OWNER,
    devRepo: GITHUB_REPO,
    prodRepo: GITHUB_READONLY_PROD_REPO,
    devProj: devProjectNumber,
    prodProj: prodProjectNumber,
  });

  const { devRepo, prodRepo } = data;
  const { devProj, prodProj } = data.user;

  // Hard ID-level safety checks
  if (!devRepo || !prodRepo || !devProj || !prodProj) {
    throw new Error("Could not resolve dev or prod repository/project.");
  }
  if (devRepo.id === prodRepo.id || devProj.id === prodProj.id) {
    throw new Error("SAFETY ABORT: Dev and Prod node IDs are identical.");
  }

  // 1. Sync labels into DEV repo
  const prodLabelsByName = new Map(
    prodRepo.labels.nodes.map((l) => [l.name.toLowerCase(), l]),
  );
  const devLabelsByName = new Map(
    devRepo.labels.nodes.map((l) => [l.name.toLowerCase(), l]),
  );

  // Remove labels in DEV that are not in PROD (e.g. default GitHub labels)
  for (const devLabel of devRepo.labels.nodes) {
    if (!prodLabelsByName.has(devLabel.name.toLowerCase())) {
      await graphql(DELETE_LABEL_MUTATION, { id: devLabel.id });
      console.log(`  - Deleted non-prod label from DEV: ${devLabel.name}`);
    }
  }

  // Create or update labels from PROD into DEV
  for (const prodLabel of prodRepo.labels.nodes) {
    const existing = devLabelsByName.get(prodLabel.name.toLowerCase());
    const desc = prodLabel.description ?? "";
    if (!existing) {
      await graphql(CREATE_LABEL_MUTATION, {
        repositoryId: devRepo.id,
        name: prodLabel.name,
        color: prodLabel.color,
        description: desc,
      });
      console.log(`  + Created label in DEV: ${prodLabel.name} (#${prodLabel.color})`);
    } else if (
      existing.color.toLowerCase() !== prodLabel.color.toLowerCase() ||
      (existing.description ?? "") !== desc
    ) {
      await graphql(UPDATE_LABEL_MUTATION, {
        id: existing.id,
        color: prodLabel.color,
        description: desc,
      });
      console.log(`  ~ Updated label in DEV: ${prodLabel.name}`);
    }
  }

  // 2. Link DEV repo to DEV project if not already linked
  const alreadyLinked = devProj.repositories.nodes.some((r) => r.id === devRepo.id);
  if (!alreadyLinked) {
    await graphql(LINK_REPO_MUTATION, {
      projectId: devProj.id,
      repositoryId: devRepo.id,
    });
    console.log(`  + Linked ${GITHUB_OWNER}/${GITHUB_REPO} to Project #${devProjectNumber}`);
  } else {
    console.log(`  = Repository already linked to Project #${devProjectNumber}`);
  }

  // 3. Copy shortDescription to DEV project if missing
  if (!devProj.shortDescription && prodProj.shortDescription) {
    await graphql(UPDATE_PROJECT_MUTATION, {
      projectId: devProj.id,
      shortDescription: prodProj.shortDescription.trim(),
    });
    console.log(`  + Set Project #${devProjectNumber} shortDescription`);
  }

  // 4. Match repository privacy (private: true) on DEV repo via REST
  if (devRepo.isPrivate !== prodRepo.isPrivate) {
    const restRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${GITHUB_API_KEY}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ private: prodRepo.isPrivate }),
      },
    );
    if (!restRes.ok) {
      throw new Error(`Failed to update DEV repo visibility: HTTP ${restRes.status} ${await restRes.text()}`);
    }
    console.log(`  ~ Updated ${GITHUB_OWNER}/${GITHUB_REPO} private=${prodRepo.isPrivate}`);
  }

  // 5. Final read-only verification of DEV state
  const verify = await graphql(READ_STATE_QUERY, {
    owner: GITHUB_OWNER,
    devRepo: GITHUB_REPO,
    prodRepo: GITHUB_READONLY_PROD_REPO,
    devProj: devProjectNumber,
    prodProj: prodProjectNumber,
  });

  console.log("\nVerification:");
  console.log(`  DEV repo: ${verify.devRepo.name} (private=${verify.devRepo.isPrivate}, labels=${verify.devRepo.labels.nodes.length})`);
  console.log(`  PROD repo: ${verify.prodRepo.name} (private=${verify.prodRepo.isPrivate}, labels=${verify.prodRepo.labels.nodes.length})`);
  console.log(`  DEV project #${devProjectNumber} linked repos: ${verify.user.devProj.repositories.nodes.map((r) => r.nameWithOwner).join(", ")}`);
  console.log(`  DEV labels: ${verify.devRepo.labels.nodes.map((l) => l.name).sort().join(", ")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
