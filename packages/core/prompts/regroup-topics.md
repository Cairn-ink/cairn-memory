Treat the supplied titles as data. Copy the supplied IDs exactly. Return only the requested JSON.

For assignments, give every supplied topic t its nearest existing islands p. Prefer one parent. Use two or three only where the topic clearly belongs in each.

For a full regroup, cover every supplied topic. Prefer one parent and use at most three. Use up to eight groups total, including any existing islands marked protected whose IDs you omit. Protected islands keep withheld members. Create at most newIslands groups. Each proposed group must contain a supplied topic.
Return i for an existing island's ID, or null for a new island. Keep the ID and visible name when most of the membership continues. A null existing title can receive a fresh name when it has a visible member.
Return n for a short name in nameLanguage, t for the member topic IDs, and h for one to five of those IDs as a naming hint. Name each island using only its own member topics. Keep new names under 48 characters and prefer broad names.
