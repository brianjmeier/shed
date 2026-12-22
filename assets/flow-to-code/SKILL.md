---
name: flow-to-code
description: How to move work an agent does by hand down to the cheapest thing that can do it reliably. Use when a session shows a repeatable flow, or before proposing a skill that lists steps.
---

# Turning a flow into code

An agent that works through the same steps every time is slow, costs tokens, and does it slightly differently each run. Most of those steps never needed a model. Put each one on the highest rung that can do it.

| Rung | Use it when | Typical signs |
| --- | --- | --- |
| **1. Code**: script, CLI, existing tool or MCP server | The result follows from the input by rules you can write down | Calling an API, parsing, filtering, counting, renaming, running commands in order, checking a format |
| **2. Decision model**: Jev or another | Someone has to judge meaning, but the answer is a yes/no, a pick from a known list, or a score | "Is this related?", "which team?", "how severe?" |
| **3. One LLM call** | The output is new text, or the possible answers cannot be listed | Summarise, draft, extract free-form fields, rewrite |
| **4. Agent**: skill or subagent | What to do next depends on what was just found, over several steps | Debugging, open-ended research, changing unfamiliar code |

## How to work down it

1. Write the flow as steps, using the turns where the agent actually did it.
2. Start every step at rung 1. Move it down only when you can name the input that breaks the rung above. "It might be fuzzy" is not a reason. An example from the session is.
3. **Split before you move down.** One step that needs judgment does not pull the others with it. Fetching, filtering, looping, thresholds and writing results stay in code, and the code calls the model for that single step.
4. The tool's rung is the lowest rung any of its steps needs.

Example: "triage new issues" looks like an agent's job. Listing issues is code. Dropping ones already labelled is code. Choosing one of six labels is a decision. Applying the label is code. So it is a script with one decision call, and no agent.

## When it is worth doing

- The flow appears more than once, or the user plainly does it regularly (a release, a triage, a report).
- Its inputs can be passed as arguments.
- No existing command already does it. If one does, a line of instructions naming that command beats a new script.

Also look at skills the agent followed or that were stripped out. If the body is a fixed list of commands, propose the tool instead of restoring it, and say in the rationale which skill it replaces. If only part of a skill is fixed, propose the tool for that part.

## Writing the script

- One file, standard library only. `node` (22+, ES modules, has `fetch`), `python` (3.10+) or `bash`. Use the language the project already uses for scripts.
- Take inputs as arguments. Never hardcode a name, id or path that was only true in this session.
- Print the result to stdout in a compact form, errors to stderr, and exit non-zero on failure. Say what to do about an error, because an agent will read it.
- Call only commands and endpoints that worked in the session or that you are sure of. You cannot run the script, so keep it simple enough to check by reading.
- Pass values to subprocesses as argument lists, not by building shell strings.
- Anything that deletes, publishes, sends or pays: print what would happen, and act only with an explicit `--yes`.
- Read keys from environment variables and list their names in `env`. Never put a value in the code. `list_harness` shows which model keys the user has set. Prefer a provider they already have.

## Rung 2: a decision call

A decision model takes some state and typed questions, and returns answers with probabilities. There is no text to parse, and the code can act on how sure it is.

Jev, with `TYPESAFE_API_KEY`:

```js
const response = await fetch("https://api.typesafe.ai/v1/systemone", {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({
    model: "jev-latest",
    state: { title: issue.title, body: issue.body },
    questions: {
      label: { type: "choice", instructions: "Which label fits this issue", criteria: { bug: "Something is broken", feature: "Asks for something new", other: "Neither of these" } },
      urgent: { type: "noul", instructions: "The issue blocks people from working" },
      detail: { type: "score", instructions: "How complete the report is", criteria: ["No steps", "Some steps", "Can be reproduced"] },
    },
  }),
});
if (!response.ok) throw new Error(`Jev answered ${response.status}: ${await response.text()}`);
const { answers } = await response.json();
// answers.label.choice, answers.label.confidence; answers.urgent.noul (0 to 1); answers.detail.score (0 to 2)
```

OpenAI's Decisions API, with `OPENAI_API_KEY`: `POST https://api.openai.com/v1/decisions` with `model: "gpt-6-luna"`, `input` (a string) and a `questions` array. Every question has a `name` and `instructions`. The answers come back as an array, `answers`, matched by `name`.

| `type` | Extra field | Answer |
| --- | --- | --- |
| `predicate` | | `probability` |
| `choice` | `choices: [{ value, description }]` | `choice`, `confidence` |
| `score` | `levels: [{ label, description }]`, lowest first | `score`, counting levels from 0 |

- Ask everything about one item in one request.
- Give a choice an "other" option, so a bad fit does not get forced into a label.
- Decide in code what happens when confidence is low: leave the item alone and list it for the user. Set the bar higher where a mistake costs more.

## Rung 3: one LLM call

Fixed prompt in the script, input passed as data, no tools and no loop. Ask for a set structure and check it in code before using it. If it can be checked by a rule or a decision call, do that.

## Rung 4: an agent

What is left is real judgment over several steps. Write a skill, have it call the tools from the rungs above for the fixed parts, and keep its body about the judgment. Suggest a subagent inside the skill only when the work is large enough to need its own context.
