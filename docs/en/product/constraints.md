# Product and UI constraints

- One Hub, many Linux Agents, and DuckDB is the only production database; the scope is defined by [Requirements](../requirements.md).
- The admin nodes page uses only the management list; the public page supports cards/list, and the default value rules are in [Domain rules](../domain.md).
- Anonymous pages do not show IPs, notes or credentials; hiding a button is no substitute for server-side permission checks.
- Layouts adapt from 320 CSS px. On mobile the main actions stay reachable; IPv6 addresses and errors may wrap, node names on status page cards are truncated on one line, and the list and the detail show the full name.
- A unit stays on the same line as its value, and changes do not push adjacent content; for tokens, fonts and text language see [UI implementation](../ui/implementation.md).
- Touch targets are at least 44px and keyboard focus is visible; dialogs can be cancelled and return to the trigger.
- Solid surfaces and thin dividers, with no background blur.
- Online and normal resources are green, and high usage uses amber/red; text or shape expresses the status as well.
- Focusing an input does not add a bottom line or a thick black outline. Errors are shown in place and do not push other controls.
- The copy icon sits close to the value, shown on hover/focus on desktop, and a faint hint stays on touch screens. Toggling navigation does not change the underlying layout.
- Product text expresses only objects, actions, states and necessary help; design explanations, implementation process and task instructions do not enter product content.

The current UI specification is the prototype in `designs/romi-next/`, whose `ui-contract.json` holds the status and source file mapping; capabilities and boundaries are in [UI capabilities](../ui/capabilities.md).
