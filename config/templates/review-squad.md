# Review squad
goal: Land a change, then have an independent reviewer check it before it is called done.

## Implement the change
agent: worker
spec: Read the task in the prompt, implement it on the current branch, and run the project's checks. Report the files you touched, the commands you ran and their output, and anything you could not finish.

## Review the change
agent: reviewer
deps: Implement the change
spec: Review the working tree as an independent reviewer. Read the diff, look for correctness, regressions and missing tests, and order your findings by severity. End with a verdict: SHIP, SHIP WITH NITS or BLOCK. Do not edit files.
