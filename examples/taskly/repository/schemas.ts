import { z } from "@graphoria/server/config";

import { Public_TasksSchema } from "../models/tasks";
import { Public_CommentsSchema } from "../models/comments";

// Derived from the full-row schema in models/. A new column goes there, into the pick, and into the
// handler and the three INSERTs that use it.
// Engine-independent: every repository takes the same input, only the statement differs.
export const insertTaskSchema = Public_TasksSchema.pick({
  org_id: true,
  project_id: true,
  title: true,
  assignee: true,
  created_by: true,
});
export type InsertTaskInput = z.infer<typeof insertTaskSchema>;

export const insertCommentSchema = Public_CommentsSchema.pick({
  org_id: true,
  task_id: true,
  author: true,
  body: true,
});
export type InsertCommentInput = z.infer<typeof insertCommentSchema>;
