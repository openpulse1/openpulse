# OpenPulse skills

One shared set of working skills for everyone who builds OpenPulse. Each skill is a
folder with a `SKILL.md` (front matter `name` and `description`, then the instructions).

The tools read them through links that are not committed:

```
ln -s ../skills .agents/skills
ln -s ../skills .claude/skills
```

Rules: one skill, one purpose; state current facts with the file or resource they come
from; update the skill in the same change that makes it stale.
