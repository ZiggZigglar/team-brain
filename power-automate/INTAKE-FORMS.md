# Intake from Microsoft Forms

Lets people without an AI assistant add facts: one Microsoft Form per department, a flow that
sends each answer to the **private inbox repo**, and the nightly editor takes it from there.
Read 2026-12-10 from Microsoft Learn; items marked "(verify)" were not confirmed.

## Cost

- Microsoft Forms connector: **Standard** (https://learn.microsoft.com/en-us/connectors/microsoftforms/).
  It works with organisational accounts only.
- GitHub connector: **Standard** (https://learn.microsoft.com/en-us/connectors/github/).
- The GitHub connector has **no "create file" action**, and the HTTP action that could call the
  GitHub files API is **Premium**. So this guide uses the Standard action
  **Create a repository dispatch event (Preview)**, and a small workflow in the inbox repo writes
  the file. No premium licence is needed (Standard connectors still need a Microsoft 365 plan that includes Power Automate). (verify) the action is still listed in your tenant.

## Security rules (read first)

- The flow writes **only to the private inbox repo**, never the main repo. A pasted secret then
  never reaches main's history.
- The secret scanner does **not** run on this door. The nightly pre-scan in the main repo scans
  every inbox item (all doors) before Claude reads anything, quarantines flagged items and alerts
  the admin with item id and rule only. Tell form users not to paste passwords or keys anyway.
- The dispatch payload is untrusted text. `forms-intake.mjs` checks every field and the workflow
  passes values through env vars, never inside script text.
- The flow's GitHub account needs **Write** access to the inbox repo only. Use a different
  account than the approval flow if you can (least privilege).

## Steps

1. **Form.** Create one form per department, set to "Only people in my organization can
   respond" with "Record name" turned on. One question: "What should the team know?" (long text).
   Do not add a "Your name" question: the author is always the signed-in responder (from the
   response details), so nobody can file a fact under someone else's name.
2. **Inbox repo files.** Copy `power-automate/inbox-repo/forms-intake.mjs` to the root of the
   inbox repo and `forms-intake.yml` to its `.github/workflows/`.
3. **Flow** (one per form):
   1. Trigger: Microsoft Forms **When a new response is submitted** (pick the form).
   2. Forms **Get response details** (Response Id from the trigger).
   3. Office 365 Users **Get user profile (V2)** (standard) with the Responders' Email from the
      response details, for the responder's display name and mail. Never use a typed-in name.
   4. GitHub **Create a repository dispatch event (Preview)**: repository = the inbox repo, event
      type `forms-intake`, client payload:
      ```json
      {
        "department": "sales",
        "author": "<display name from the user profile>",
        "email": "<mail from the user profile>",
        "body": "<answer to the long text question>",
        "responseId": "<Response Id>",
        "submittedAt": "<submit date, as 2026-12-10T14:02:00Z>"
      }
      ```
      `department` is typed in by hand for each form (never taken from an answer). (verify) the
      field name for the payload in the action.
4. **Test** with one harmless response. A file
   `inbox/<department>/<timestamp>-forms-<department>-<response id>.md` should appear with
   `door: Forms`. The department is part of the id because every form numbers its responses
   from 1: Sales response 5 is `forms-sales-5`, Finance response 5 is `forms-finance-5`. If two
   inbox files ever share an id, the nightly run uses neither, keeps both and alerts the admin
   with the id only.

## Format written

```
---
author: Dana Reyes
email: dana@bluebird.example
sourceType: person
door: Forms
department: sales
createdAt: 2026-12-10T14:02:00.000Z
id: forms-sales-42
---
The text of the answer.
```

The same front matter the MCP door writes, so the nightly tools handle both alike.

## Limits

- A dispatch payload may have at most 10 top-level properties (this flow uses 6). (verify)
- Response ids are numbers; repeated runs of the flow for one response are rejected because the
  file already exists (the script refuses to overwrite).

## Teams intake

A Teams message-to-brain path is not built. Use the form, or the MCP `add_to_inbox` tool.
