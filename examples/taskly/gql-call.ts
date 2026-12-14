import { createGraphQLEngine } from "@graphoria/server";

import config from "./graphoria";

const { execute } = await createGraphQLEngine({ configuration: config });

const data = await execute(
  `
    query Dashboard($assignee: String!) {
      pg_tasks(
        where: { assignee: { eq: $assignee }, status: { neq: "done" } }
        orderBy: [{ priority: DESC }]
      ) {
        id
        title
        status
        priority
        due_date
        is_overdue
        age_days
      }
    }
`,
  {
    assignee: "evan",
  },
  {
    role: "superadmin",
  },
);

console.log(data);
