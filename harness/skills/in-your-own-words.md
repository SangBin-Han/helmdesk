# In Your Own Words (Intent Check)

Use before implementing any ambiguous feature, UX change, or multi-file refactor.
Goal: catch misaligned intent before writing code.

## Steps

1. Read the user's request and the relevant existing code/files — do not assume the first interpretation is right.
2. Restate the task in **3 short lines** in your own words (Korean when shown to the human, English in internal specs):
   - **What changes**: the concrete behavior or UI outcome to deliver.
   - **What stays untouched**: adjacent features, data formats, or workflows that must not change.
   - **Done criteria**: 1–2 observable checks that prove it works.
3. Surface any hidden ambiguity, contradiction, or simpler alternative in 1 line.
4. If intent is genuinely unclear or has multiple reasonable interpretations, confirm with the human/PM before coding. Once confirmed, keep the implementation strictly inside those 3 lines.
