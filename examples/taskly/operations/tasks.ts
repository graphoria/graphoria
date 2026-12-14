import { operation, z } from "@graphoria/server/config";
import { insertTaskSchema } from "../repository/schemas";
import type { TasklyRepo } from "../repository";

// Shared schema — GraphQL input and REST body use the same Zod object.
// The pure DB insert schema without the tenant, which the handler takes from its caller, plus the
// operation-specific "comment" field.
export const createTaskInputSchema = insertTaskSchema.omit({ org_id: true }).extend({
  comment: z.string().optional(),
});

export const createTaskOutputSchema = z.object({
  taskId: z.number(),
  commented: z.boolean(),
});

export const tasks = {
  createTaskWithComment: operation.typed<{ mysql: TasklyRepo }>()({
    description: "Create a task (and optional first comment), then publish taskAssigned",
    input: createTaskInputSchema,
    output: createTaskOutputSchema,
    handler: async ({ repository, queues, caller }, input) => {
      // Row filters do not cover the repository's SQL: the tenant comes from the token, not the input.
      const org_id = caller.session?.claims?.org_id;
      if (typeof org_id !== "number") throw new Error("The caller has no org_id claim");

      // They do cover caller.gqlQuery, so the other tenant's projects are not found.
      const { data } = await caller.gqlQuery<{ mysql_projects: { id: number }[] }>(
        "query ($id: Int!) { mysql_projects(where: { id: { eq: $id } }) { id } }",
        { id: input.project_id },
      );
      if (!data?.mysql_projects.length) throw new Error(`Project ${input.project_id} not found`);

      const [task] = await repository.mysql.insertTask({
        org_id,
        project_id: input.project_id,
        title: input.title,
        assignee: input.assignee,
        created_by: input.created_by,
      });

      if (task) {
        if (input.comment) {
          await repository.mysql.insertComment({
            org_id,
            task_id: task.id,
            author: input.created_by,
            body: input.comment,
          });
        }
        // Publisher resolver name = `${queueName}_${publisherKey}`.
        queues.sendMessage("events_taskAssigned", {
          taskId: task.id,
          assignee: input.assignee,
          orgId: org_id,
        });
      }

      return { taskId: task!.id, commented: Boolean(input.comment) };
    },
    graphql: {},
    rest: {
      path: "/tasks",
      method: "POST",
      body: createTaskInputSchema,
    },
  }),
};
