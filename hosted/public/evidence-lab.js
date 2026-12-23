const repo = 'https://github.com/labishbardiya/row-103'
const records = repo + '/blob/cd52cef12c2e7b7fd8349c0a3cf9400149e69509/runs/'
const night = records + 'night-20261223-0005/night-shift.log'

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

function entry(title, description, links, open = false) {
  const detail = element('details')
  detail.open = open
  const actions = element('div', '', 'lab-actions')
  for (const [label, href] of links) {
    const link = element('a', label)
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    actions.append(link)
  }
  detail.append(element('summary', title), element('p', description), actions)
  return detail
}

function section(title, context, ...entries) {
  const card = element('section', '', 'lab-card')
  card.append(element('h3', title), element('p', context, 'lab-status'), ...entries)
  return card
}

export function mountEvidenceLab(root) {
  const timeline = element('div', '', 'lab-grid')
  timeline.append(
    section('Overnight decisions', '23 Dec 2026 · IST · 37 monitoring cycles',
      entry('00:05:08 · Why did row 103 disappear?',
        'The query sorted by timestamp and ID, but the next page only checked the timestamp. With two rows per page, the investigator reproduced a skip when timestamps tied.',
        [['Inspect the failing case', night + '#L9-L19']], true),
      entry('00:05:29 · Send the repair for review',
        'Tirion produced patch 2aefefac84ef. Omega handed it to the reviewer and verifier. Local checks passed. SonarQube approval was still required.',
        [['Follow the handoff', night + '#L25-L42']]),
      entry('06:15:07 · Compare 3,700 cases',
        'The original query failed 1,356 synthetic SQLite cases. The monitored PR #1 failed zero. These counts measure the test scenarios, not production traffic.',
        [['Read the final totals', night + '#L221-L225'], ['Inspect PR #1', repo + '/pull/1']])
    ),
    section('Separate verification runs', 'Each check below used its own run and evidence.',
      entry('Crash drill · Did the repair survive?',
        'Worker 2965 stopped during verification. Worker 3511 resumed from the Omega checkpoint with the same patch, 6246072cd436. The repair ran once. Verification passed locally.',
        [['Compare both workers', records + 'release-recovery.jsonl#L5-L11']]),
      entry('S4036 replay · Reject the first attempt',
        'The verifier rejected Tirion’s first edit. The retry matched the historical fix byte for byte. This replay did not produce a fresh SonarQube scan.',
        [['Compare the attempts', records + 'release-sonar-rehearsal.json#L40-L59']]),
      entry('Telegram PR #4 · Check the real gate',
        'SonarQube flagged five findings. The corrected revision passed with zero annotations.',
        [['Failed check', repo + '/runs/158694506059'], ['Passing check', repo + '/runs/158695338748']])
    )
  )
  root.replaceChildren(timeline,
    section('Three upstream contributions', 'Two bug reports and one proposed fix.',
      entry('Tirion #9 · Timeout with open input',
        'An unattended command could outlive its one-second timeout when standard input stayed open. We reproduced the delay offline with Node and Python.',
        [['Read the reproduction', 'https://github.com/tirioncode/tirion/issues/9']]),
      entry('Omega #851 · Removed input returned on resume',
        'We constructed a checkpoint history where recovery restored an input that a later step had removed.',
        [['Read the issue', 'https://github.com/future-agi/omega/issues/851']]),
      entry('Omega PR #852 · Preserve input removal',
        'Our proposed change saves a snapshot when input is removed and clears the remembered input so recovery can respect that change.',
        [['Review the proposed fix', 'https://github.com/future-agi/omega/pull/852']])
    )
  )
}
