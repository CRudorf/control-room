# Drafts live here, and the project's own command creates the ticket

The user reviews tickets before they reach the tracker: the text, points, sprint, labels, assignee and status. Then he creates the ticket and starts a session on it, from any of his devices.

## Approaches

- **Drafts in the control room, created by a command the project names (picked).** One copy in SQLite behind the server every device opens, so there is nothing to sync. It works only while this machine is on, which starting a session needs anyway. Each project already has a tested way to create a ticket with its own fields, and the setting points at it.
- **Drafts on a shared page outside.** It opens when this machine is off, but the server can't read it without an agent in between, and creating a ticket or starting a session still needs this machine.
- **Ticket creation in jira.py.** One less setting, but custom fields, boards and statuses differ by tracker, and a project that has a script would have two that drift apart.

## Consequences

- The command gets a ticket file as its last argument, and `--dry-run` for the preview the user confirms. The file is `Header: value` lines (Title, Type, Labels, Assignee, Points, Sprint, Status), a line of three dashes, then the description in Markdown. It prints `-> ABC-12` for a ticket it made. `Creating tickets` marks the point where it starts to write.
- A create can end with no answer (a timeout, a crash). The draft is then `unsure` and can't be created again until the user says whether the ticket exists, because a second ticket is seen by the whole team.
- A save names the revision it was read at. An older one is refused, so two devices can't write over each other.
- A project's `agents.acts` set to 0 stops every start, message and close the user didn't ask for, so a control room can sit beside sessions it didn't start.
