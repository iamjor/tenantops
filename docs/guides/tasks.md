# Tasks

Audience: workspace members with `tasks.manage`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

"Operational tasks. Private tasks are visible only to you; shared tasks to the workspace team." Tasks are internal to TenantOps; "Internal task calendar. Not synchronized with Outlook or Teams."

## Where and what

Operate > Tasks. Views: List, Board, Calendar. Filters: My tasks, Team tasks, All visible, Overdue, Due soon, Source (From finding, From job, Manual). Times are shown in the workspace time zone ("Times in {tz}").

| Field              | Values                                                             |
| ------------------ | ------------------------------------------------------------------ |
| Title, Notes       | Free text (title up to 200 characters)                             |
| Status             | To do, In progress, Blocked, Done                                  |
| Priority           | Low, Normal, High, Urgent                                          |
| Visibility         | Private (you only) or Shared (workspace team)                      |
| Assignee           | A workspace member; private tasks can only be assigned to yourself |
| Due date, Due time | All-day date, or date plus local time                              |

## Routine

1. "New task", fill in the fields, save.
2. Board view: move cards between statuses by editing the status.
3. From a finding: "Create task" on the Findings page links the task to the finding. One open task per finding and visibility.

Example: "Review guest access for synthetic Contoso partner", Shared, High, due next Friday.

Audit: `task.create`, `task.update`, `task.delete`. If two people edit at once, the second save shows "Someone else changed this record. Reload and try again."

## Limitations

Tasks have no reminders or email notifications. A local time that does not exist on a daylight-saving change is refused ("That local time does not exist...").
