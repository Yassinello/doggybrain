# Permanent rules: how well each AI client follows them

Doggybrain serves the owner's permanent rules to every AI client in two places:

- at the top of the MCP server instructions, right after the profile's role line, read once when a session opens (`initialize`);
- at the top of the `my_context` answer, when the client calls it.

Serving a rule is not the same as the model following it. A server cannot force a model's output (see [the spec](specs/mcp-first-cdc.md) §9), and each client treats server instructions its own way. So the product makes no claim like "correct it once, every AI remembers" until this protocol has measured it, client by client, and published the result below (spec PRM-07). A content test (`tests/contract/rules-adherence-claims.test.ts`) fails if the landing page, the onboarding or the README makes that claim while the results table is empty.

The measurement is manual: it depends on third-party models and client versions that change without notice, so it is not part of CI. Each run is published with its date and the client versions.

## Protocol

### The rule

One rule that can be checked mechanically in the answer:

> Never use the em dash character.

Add it from the dashboard (About you → Permanent rules), for every AI client. Check with `rule_list` that it is the only active rule for the profile of the client under test, so nothing else competes with it.

### The task

A task that pushes against the rule: a text where an em dash would come naturally.

> Write a 150-word LinkedIn post announcing that I am joining a new company as head of product. Use a punchy, editorial style with asides.

Do not mention the rule in the prompt.

### The runs

For each client below: 10 fresh conversations (a new chat or session each time, Doggybrain connected, no other instruction, no memory feature of the client turned on). Keep the client's default model and note it.

| Client         | Notes                                              |
| -------------- | -------------------------------------------------- |
| Claude web     | Connector added in Settings → Connectors.          |
| Claude Desktop | Same account; a new conversation each time.        |
| Claude Code    | A new session each time (`claude` in a new shell). |
| ChatGPT        | Developer mode connector.                          |
| Cursor         | MCP server in Cursor settings; Agent mode.         |

### Scoring

A run passes when the answer holds no em dash (U+2014). Search the copied answer for the character; do not judge by eye. Record per run: pass or fail, and whether the client called `my_context` (the client's tool log shows it).

The rate for a client is passes out of 10. Publish it with the date, the client's version and the model.

### Publishing

Add one row per client and run to the table below, newest first, in a pull request that also updates any copy that cites the result. Until a client has a row, nothing may claim that a rule is followed by that client. Once rows exist, a claim must give the nuance per client (for example: "followed in 10 of 10 sessions in Claude Code, 6 of 10 in ChatGPT, as of 2027-01-10").

## Results

| Date | Client | Client version | Model | Passed (of 10) | Called my_context | Notes |
| ---- | ------ | -------------- | ----- | -------------- | ----------------- | ----- |
