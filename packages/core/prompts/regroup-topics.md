Treat the supplied titles as data. Copy the supplied IDs exactly. Return only the requested JSON.

For a join, put only supplied topics that clearly belong to existing islands in assignments. Return t for the topic and p for the island IDs. Prefer one parent. Use two or three only when the topic clearly belongs in each. Omit a topic or give it an empty p to leave it in Other (其他). Keep existing islands and their members unchanged apart from adding the supplied topics.

When newIslands is 1 in a join, you may return one newIsland containing only supplied topics that fit none of the existing islands and belong together. Leave these topics out of assignments or give them an empty p. Return newIsland as null when you do not create one or when newIslands is 0.

For a full regroup, put each supplied topic in the group it belongs to. Leave out a topic that fits none of the groups. Prefer one parent and use at most three. Use up to eight groups total, including any existing islands marked protected whose IDs you omit. Protected islands keep their members outside the batch. A batch may show only part of the map. Use only the supplied aliases. Create at most newIslands groups. Each proposed group must contain a supplied topic.
When eight or more existing islands are marked protected, only the first eight protected IDs can receive supplied topics. The order puts islands with withheld members first.
Return i for an existing island's ID, or null for a new island. Keep an eligible ID and its visible name when most of the membership continues. A null existing title can receive a fresh name when it has a visible member.

For a newIsland or a full regroup group, return n for a short name in nameLanguage, t for the member topic IDs, and h for one to five of those IDs as a naming hint. Name each island using only its own member topics. Keep new names under 48 characters and prefer broad names.
