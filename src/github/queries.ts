import type { BatchFieldMutationOp } from "./types";

const ITEM_NODE_FRAGMENT = `
  id
  fullDatabaseId
  type
  isArchived
  updatedAt
  content {
    __typename
    ... on Issue {
      id
      number
      title
      body
      state
      url
      updatedAt
      labels(first: 20) {
        nodes {
          name
        }
      }
    }
    ... on DraftIssue {
      id
      title
      body
      updatedAt
    }
    ... on PullRequest {
      id
      number
      title
      body
      state
      url
      updatedAt
      labels(first: 20) {
        nodes {
          name
        }
      }
    }
  }
  fieldValues(first: 20) {
    nodes {
      __typename
      ... on ProjectV2ItemFieldSingleSelectValue {
        name
        field {
          ... on ProjectV2FieldCommon {
            name
          }
        }
      }
      ... on ProjectV2ItemFieldMultiSelectValue {
        options {
          name
        }
        field {
          ... on ProjectV2FieldCommon {
            name
          }
        }
      }
      ... on ProjectV2ItemFieldTextValue {
        text
        field {
          ... on ProjectV2FieldCommon {
            name
          }
        }
      }
      ... on ProjectV2ItemFieldNumberValue {
        number
        field {
          ... on ProjectV2FieldCommon {
            name
          }
        }
      }
    }
  }
`;

export const BOOTSTRAP_QUERY = `
query BootstrapMetadata($owner: String!, $repo: String!, $projectNumber: Int!) {
  viewer {
    id
    login
    name
  }
  rateLimit {
    cost
    remaining
    resetAt
  }
  repository(owner: $owner, name: $repo) {
    id
    name
    nameWithOwner
    url
    isPrivate
    isArchived
    hasIssuesEnabled
    viewerPermission
    defaultBranchRef {
      name
    }
    labels(first: 100) {
      nodes {
        id
        name
        color
        description
      }
    }
  }
  repositoryOwner(login: $owner) {
    __typename
    login
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        id
        number
        title
        url
        public
        closed
        viewerCanUpdate
        items(first: 1) {
          totalCount
        }
        fields(first: 50) {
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
          }
        }
        views(first: 30) {
          nodes {
            id
            number
            name
            layout
            filter
          }
        }
      }
    }
  }
}
`;

export const COLD_ITEMS_PAGE_QUERY = `
query ColdItemsPage($owner: String!, $projectNumber: Int!, $after: String) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        items(first: 100, orderBy: { field: POSITION, direction: DESC }, after: $after) {
          totalCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ${ITEM_NODE_FRAGMENT}
          }
        }
      }
    }
  }
}
`;

export const WARM_DELTA_QUERY = `
query WarmDeltaSync($owner: String!, $projectNumber: Int!, $deltaQuery: String!, $after: String) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        all: items(first: 1) {
          totalCount
        }
        delta: items(first: 100, query: $deltaQuery, after: $after) {
          totalCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ${ITEM_NODE_FRAGMENT}
          }
        }
      }
    }
  }
}
`;

export const ITEM_IDS_PAGE_QUERY = `
query ProjectItemIdsPage($owner: String!, $projectNumber: Int!, $after: String) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        items(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
          }
        }
      }
    }
  }
}
`;

export const SINGLE_ITEM_QUERY = `
query GetProjectItemFresh($projectItemId: ID!) {
  rateLimit {
    cost
    remaining
    resetAt
  }
  node(id: $projectItemId) {
    ... on ProjectV2Item {
      ${ITEM_NODE_FRAGMENT}
    }
  }
}
`;

export const RECENT_REPO_ISSUES_QUERY = `
query RecentRepoIssues($owner: String!, $repo: String!, $first: Int!) {
  repository(owner: $owner, name: $repo) {
    issues(first: $first, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        id
        number
        title
        body
        url
        updatedAt
      }
    }
  }
}
`;

export const CREATE_LABEL_MUTATION = `
mutation CreateLabel($input: CreateLabelInput!) {
  createLabel(input: $input) {
    label {
      id
      name
      color
      description
    }
  }
}
`;

export const CREATE_ISSUE_MUTATION = `
mutation CreateIssue($input: CreateIssueInput!) {
  createIssue(input: $input) {
    issue {
      id
      number
      url
      updatedAt
    }
  }
}
`;

export const UPDATE_ISSUE_MUTATION = `
mutation UpdateIssue($input: UpdateIssueInput!) {
  updateIssue(input: $input) {
    issue {
      id
      updatedAt
    }
  }
}
`;

export const ADD_PROJECT_ITEM_MUTATION = `
mutation AddProjectV2ItemById($input: AddProjectV2ItemByIdInput!) {
  addProjectV2ItemById(input: $input) {
    item {
      id
      fullDatabaseId
      updatedAt
    }
  }
}
`;

export const DELETE_PROJECT_ITEM_MUTATION = `
mutation DeleteProjectV2Item($projectId: ID!, $itemId: ID!) {
  deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) {
    deletedItemId
  }
}
`;

export const DELETE_ISSUE_MUTATION = `
mutation DeleteIssue($issueId: ID!) {
  deleteIssue(input: { issueId: $issueId }) {
    repository {
      nameWithOwner
    }
  }
}
`;

export const DELETE_LABEL_MUTATION = `
mutation DeleteLabel($id: ID!) {
  deleteLabel(input: { id: $id }) {
    clientMutationId
  }
}
`;

export function buildBatchFieldMutation(
  projectId: string,
  itemId: string,
  ops: readonly BatchFieldMutationOp[],
): { query: string; variables: Record<string, unknown> } {
  const varDefs = ["$projectId: ID!", "$itemId: ID!"];
  const selections: string[] = [];
  const variables: Record<string, unknown> = { projectId, itemId };

  ops.forEach((op, idx) => {
    varDefs.push(`$f${idx}: ID!`);
    variables[`f${idx}`] = op.fieldId;
    if (op.kind === "update") {
      varDefs.push(`$v${idx}: ProjectV2FieldValue!`);
      variables[`v${idx}`] = op.value;
      selections.push(
        `u${idx}: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${idx}, value: $v${idx} }) { projectV2Item { id updatedAt } }`,
      );
    } else {
      selections.push(
        `c${idx}: clearProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${idx} }) { projectV2Item { id updatedAt } }`,
      );
    }
  });

  const query = `mutation BatchUpdateFields(${varDefs.join(", ")}) {\n  ${selections.join("\n  ")}\n}`;
  return { query, variables };
}
