const caseyEmail = "casey.taylor@example.com";
const caseyPhone = "0912-555-018";
const fact = "takes over the kiln schedule from next Monday";
const colleague = `My colleague Casey Taylor (${caseyEmail}, ${caseyPhone}) ${fact}.`;
const maskedColleague = `My colleague Casey Taylor ([REDACTED], [REDACTED]) ${fact}.`;

export const contacts = [
  ...[
    caseyEmail, caseyPhone, "pat.k@example.org", "+1-202-555-0143", "0933-555-072",
    "(202) 555-0143", "202.555.0143", "01.23.45.67.89", "+49 (30) 5555/0123",
    "555-0143", "0555018", "+1234567", "٠٥٥٥٠١٨", "2025550143",
    "0912\n555\n018", "202-555-0143x42", "202-555-0143 ext. 42",
    "202-555-0143 ext 42", "202-555-0143 分機 42", "020(55550143)ext42",
    "41 (0)79.123.45.67", "+12345678.90",
    "２０２－５５５－０１４３", "２０２５５５０１４３", "٢٠٢-٥٥٥-٠١٤٣",
    "café@example.com", "小禾@example.com", "casey@例子.公司", '"casey lee"@example.com',
    "ｃａｓｅｙ＠ｅｘａｍｐｌｅ．ｃｏｍ", "casey@[192.0.2.1]",
    String.raw`"casey \"lee\""@example.com`,
    ..."‐‑‒–—―−﹘﹣－־".split("").map(dash => `202${dash}555${dash}0143`),
  ].map(detail => [`Contact: ${detail}.`, "Contact: [REDACTED]."]),

  ...[
    "+1.2025550143", "+886.912345678", "+41 (0)79.123.45.67", "+32 (0)2.123.45.67",
    "+34 91.234.56.78", "+351 21.123.45.67", "+886.912.345.678", "+34 912.345.678",
  ].map(detail => [`Casey's phone is ${detail}.`, "Casey's phone is [REDACTED]."]),

  ...[
    [colleague, maskedColleague],
    ["Please remember this: my work email is glaze.fixture@example.net, and I review the glaze orders every Friday.",
      "Please remember this: my work email is [REDACTED], and I review the glaze orders every Friday."],
    ["幫我記住：我的手機是 0912-555-246，之後窯爐排程的通知都打這支。",
      "幫我記住：我的手機是 [REDACTED]，之後窯爐排程的通知都打這支。"],
    ["我鄰居的手機是0933-555-072", "我鄰居的手機是[REDACTED]"],
    ["Email me at casey@example.com (this inbox belongs to Casey).",
      "Email me at [REDACTED] (this inbox belongs to Casey)."],
    ["Call me at 202-555-0143 (Casey's number while mine is down).",
      "Call me at [REDACTED] (Casey's number while mine is down)."],
    ["> Casey’s scheduling update\nMy email is casey@example.com.",
      "> Casey’s scheduling update\nMy email is [REDACTED]."],
    ["Casey: «For scheduling. My email is casey@example.com. Thanks!»",
      "Casey: «For scheduling. My email is [REDACTED]. Thanks!»"],
    ["My email: me@example.net, casey@example.com", "My email: [REDACTED], [REDACTED]"],
    ["「mailto:casey@example.com」", "「mailto:[REDACTED]」"],
    ["Casey wrote 'me@example.net'", "Casey wrote '[REDACTED]'"],
    ["Amounts 123,456@example.com", "Amounts 123,[REDACTED]"],
    ["Casey's phone # 202-555-0143", "Casey's phone # [REDACTED]"],
    ["Casey's phones:\n0912 555 018\n0978 555 019", "Casey's phones:\n[REDACTED]"],
    ["0912 555 018 0978 555 019", "[REDACTED]"],
    ["202-555-0143 +34 91.234.56.78", "[REDACTED]"],
    ["202-555-0143 ext. 42 +49 (30) 5555/0123", "[REDACTED]"],
    ["2026-08-14 0912-555-018 0933-555-072", "2026-08-14 [REDACTED]"],
    ["Call 2:0912-555-018,0933-555-072", "Call 2:[REDACTED],[REDACTED]"],
    ["Call (1234567)", "Call ([REDACTED])"],
    ["Already [REDACTED], plus 202-555-0143.", "Already [REDACTED], plus [REDACTED]."],
    [`${"9".repeat(80)}casey@example.com`, "[REDACTED]"],
    [`"${"9".repeat(80)}"@example.com`, "[REDACTED]"],
    ['"Call 0912\n555\n018"@example.com', "[REDACTED]"],
    ['"outer "inner"@example.com"@example.net', "[REDACTED]"],
    ["casey@example.com/pat@example.org", "[REDACTED][REDACTED]"],
    ['"casey lee"@example.com+me@example.net', "[REDACTED][REDACTED]"],
  ],

  ...[
    ["ID 12345678", "ID 12345678"],
    ["order #452188341190", "order #452188341190"],
    ["order ref: 4521-8834-1190", "order ref: 4521-8834-1190"],
    ["訂單編號 2026-1201-8841", "訂單編號 2026-1201-8841"],
    ["tracking 1Z999AA10123456784", "tracking 1Z999AA[REDACTED]"],
    ["postal code 012345678", "postal code [REDACTED]"],
    ["ZIP+4 94103-1234", "ZIP[REDACTED]"],
    ["〒100-0001", "〒[REDACTED]"],
    ["Date 20261202", "Date 20261202"],
    ["USD 12345678", "USD 12345678"],
    ["room 2026-555-0143", "room [REDACTED]"],
    ["pp. 1234-5678", "pp. [REDACTED]"],
  ],

];

export const negatives = [
  "2026-08-14", "2026.12.02", "2026/12/02", "2026-09-26T10:00:00Z",
  "2026-12-02 19:05:30", "2026.12.02 19:05:30.123456789", "2026/12/02 19:05",
  "2026-12-02T19:05:30.123456789+08:00", "12:30", "09:15:30", "00:00:00.123456789",
  "$1,234.56", "1,234,567", "NT$40,000", "12345678.90", "01234567.89 %",
  ".123456789", "-12345678.90", "25.033964 121.564468", "3.14", "12.50",
  "v0.7.1", "1.2.3.4", "1.2.123456", "0x123456789abcde", "123456789a",
  "3f29c8c9d23a3d019cb097c1e724a6f4e398b521", "SW1A 1AA",
];

export const shortRuns = ["1234567", "94103", "10617"];

const letterToken = "Synthetic" + "Q9".repeat(17);
const password = "malachite!72";
const masked = "[REDACTED]";

export const secrets = [
  ...["sk-", "sk-proj-", "sk-ant-", "rk-", "pk-", "ghp_", "gho_", "ghu_", "ghs_", "github_pat_",
    ...[..."abposr"].map(type => `xox${type}-`), "sk_live_", "rk_live_"]
    .map(prefix => [`Credential ${prefix}${letterToken} remains.`, `Credential ${masked} remains.`]),
  ...["AKIA", "ASIA"].map(prefix => [`Credential ${prefix}${"A7".repeat(8)} remains.`, `Credential ${masked} remains.`]),
  [`Credential AIza${letterToken.slice(0, 35)} remains.`, `Credential ${masked} remains.`],
  [`Credential crn_pat_${"c8".repeat(19)} remains.`, `Credential ${masked} remains.`],
  [`Authorization: Bearer ${letterToken}==.`, `Authorization: ${masked}.`],
  [`Credential eyJ${letterToken}.${"b".repeat(14)}.${"c".repeat(16)} remains.`, `Credential ${masked} remains.`],
  ...["", "RSA ", "OPENSSH ", "EC ", "DSA ", "ENCRYPTED ", "EC PARAMETERS-TEST "]
    .map(type => [`Avoid -----BEGIN ${type}PRIVATE KEY-----\nMII${letterToken}\n-----END ${type}PRIVATE KEY----- here.`,
      `Avoid ${masked} here.`]),
  [`Endpoint demo+tcp://account:${password}@example.net/reports.`, `Endpoint demo+tcp://${masked}@example.net/reports.`],
  ...["password:", "passwd=", "pwd：", "password ", "passwd ", "pwd ", "密碼:", "密碼：", "口令=", "口令 "]
    .map(prefix => [`Fixture ${prefix}${password} ready.`, `Fixture ${prefix}${masked} ready.`]),
  ...["api_key", "apikey", "token", "secret", "access_key", "EXAMPLE_KEY", "SERVICE_TOKEN", "JOB_SECRET", "auth-token",
    "demo_client_secret", "api-token"].map(key => [`${key}=${password}`, `${key}=${masked}`]),
  ['password="two words"', `password=${masked}`],
  [`password=${masked}`, `password=${masked}`],
  [`Contact sk-${letterToken}@example.com.`, `Contact ${masked}.`],
];

negatives.push(
  "4798157942981530123789159852386912341591",
  "71850923-8200-4000-8000-710932410587",
  `sha256:${"a2b9".repeat(16)}`,
  `data:image/png;base64,${"0123456789".repeat(3)}AA==`,
  "#12345678", "12345678:9201", "2.10.15-rc.2+901234567",
);
