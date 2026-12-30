import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { languages, isLocale } from '../src/language.ts';
import { evaluate, scenario, shareUrl, sizes } from '../src/lib/scenario.ts';
import { headlineParts } from '../src/lib/headline.ts';
import english from '../src/site-locales/en.ts';

test('the equal-power model keeps the original denominator through every outage', () => {
  for (const total of sizes) {
    for (let offline = 0; offline <= total; offline++) {
      const { needed, available, enough } = evaluate(total, offline);
      assert.equal(needed, Math.floor(2 * total / 3) + 1);
      assert.equal(available, total - offline);
      assert.equal(enough, 3 * available > 2 * total);
    }
  }
  assert.equal(evaluate(6, 2).enough, false);
  assert.equal(evaluate(64, 21).enough, true);
  assert.equal(evaluate(64, 22).enough, false);
  assert.throws(() => evaluate(64, -1));
  assert.throws(() => evaluate(999_999_999, 1));
});

test('shared scenarios carry only bounded public counts', () => {
  for (const total of sizes) {
    const link = shareUrl('https://example.org/local?unrelated=123#old', total, 2);
    assert.equal(link, 'https://example.org/#quorum/' + total + '/2');
    assert.deepEqual(scenario(new URL(link).hash), { total, offline: 2 });
  }
  for (const value of ['4/5', '5/2', '7/03', '7/-1', '64/2.3', '64/3?x', '6/1/2', '0/0', '7/1%20']) {
    assert.equal(scenario('#quorum/' + value), undefined);
  }
  assert.throws(() => shareUrl('https://example.org', 4, 5));
});

const load = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

test('both participation links and social metadata follow the selected language', async () => {
  const { overview, ogLocales } = await import('../discovery.ts');
  const { homePath } = await import('../src/lib/localized-path.ts');
  const template = await load('../index.html');
  for (const lang of Object.keys(languages)) {
    assert.ok(isLocale(lang));
    const html = await overview(template, lang);
    const links = html.match(/<a [^>]*data-t="opTitle"[^>]*>/g) ?? [];
    assert.equal(links.length, 2);
    for (const a of links) {
      assert.ok(a.includes('href="' + homePath(lang) + 'testnet/"'));
      assert.match(a, /\bdata-join\b/);
    }
    assert.ok(html.includes('property="og:locale" content="' + ogLocales[lang] + '"'));
    const others = [...html.matchAll(/property="og:locale:alternate" content="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(others.sort(), Object.values(ogLocales).filter(id => id !== ogLocales[lang]).sort());
  }
});

test('site translations, English templates and GitHub quickstarts cover the same language set', async () => {
  assert.equal(isLocale('constructor'), false);
  assert.equal(isLocale('__proto__'), false);
  assert.equal(isLocale(''), false);
  const locales = Object.keys(languages);
  assert.equal(locales.length, 13);
  const files = await readdir(new URL('../src/site-locales/', import.meta.url));
  assert.deepEqual(files.sort(), locales.map(key => key + '.ts').sort());
  const index = await load('../../../docs/i18n/README.md');
  for (const lang of locales) {
    const catalog: typeof english = (await import('../src/site-locales/' + lang + '.ts')).default;
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(english).sort());
    for (const value of Object.values(catalog)) assert.ok(value.trim() && !/[<>]/.test(value), lang);
    assert.ok(isLocale(lang));
    const parts = headlineParts(lang, catalog.title);
    assert.ok(parts[1], 'Missing emphasis in ' + lang);
    assert.equal(parts.join('').replace(/[.。।]$/u, ''), catalog.title, lang);
    assert.notEqual(catalog.moreOffline, catalog.lessOffline);
    const link = lang === 'en' ? '../../README.md' : lang + '.md';
    assert.ok(index.includes('](' + link + ')'));
    assert.ok((await load('../../../docs/i18n/' + link)).includes('npm ci'));
  }
  for (const file of ['../index.html', '../wallet.html', '../src/header.html', '../vite.config.ts']) {
    const template = await load(file);
    for (const match of template.matchAll(/data-(?:t|aria)="(\w+)"/g)) assert.ok(Object.hasOwn(english, match[1]), match[1]);
  }
});

test('local research figures distinguish durable copies from transfers and recovery from steady traffic', async () => {
  const report = JSON.parse(await load('../public/research.json'));
  assert.equal(report.localTCP.hosts, 1);
  assert.equal(report.localTCP.runs.length, 2);
  for (const run of report.localTCP.runs) {
    assert.equal(run.status, 'PASS');
    assert.equal(run.verifiedStatusResponses, 64);
    assert.equal(run.tx, 32);
    assert.equal(run.matchedDurableBlocks, run.validators * run.distinctVerifiedCertificates);
    assert.equal(run.source, report.separateRecoveryTrial.candidate.commit);
  }
  const { before, candidate, history, savingsPercent } = report.separateRecoveryTrial;
  for (const trial of [before, candidate]) {
    assert.equal(trial.measuredPayloadBytes, trial.snapshotBodyBytes + trial.p2pInBytes);
  }
  assert.equal(history.txOk, 17612);
  assert.equal((100 * (1 - candidate.measuredPayloadBytes / before.measuredPayloadBytes)).toFixed(4), String(savingsPercent));
  assert.equal(savingsPercent.toFixed(2), '32.93');
});

test('the community page names the initiator and distinguishes the plan from current access', async () => {
  const page = await load('../index.html');
  const header = await load('../src/header.html');
  assert.ok(header.includes('href="/#community"'));
  assert.match(header, />QBCT<\/span>/);
  assert.match(page, /id="community"[^>]*aria-labelledby="community-title"/);
  assert.match(page, /href="\/handover\/"/);
  assert.match(page, /href="\/license\/" hreflang="en" data-t="licenseLink"/);
  assert.match(english.originBody, /Nopecube LLC started Qubitcent/);
  assert.doesNotMatch(english.originBody, /currently private/);
  assert.match(english.handoverBody, /will hand over full control/);
  const plan = await load('../../../docs/community-handover.md');
  assert.match(plan, /no permanent seat, veto or special access/);
  for (const lang of Object.keys(languages)) {
    const labels: typeof english = (await import('../src/site-locales/' + lang + '.ts')).default;
    for (const name of ['Nopecube LLC', 'Qubitcent', 'MIT']) assert.ok(labels.originBody.includes(name), lang + ' ' + name);
    assert.ok(labels.handoverBody.includes('Nopecube'), lang);
  }
});

test('the handover is a localized document with four proposed steps and separate launch conditions', async () => {
  const { englishPlan, handover } = await import('../handover.ts');
  const template = await load('../handover/index.html');
  const original = englishPlan();
  assert.match(original.summary, /no permanent seat, veto or special access/);
  assert.match(original.note, /proposal for public review/);
  assert.match(original.launch, /cannot convert to mainnet funds/);
  for (const lang of Object.keys(languages)) {
    assert.ok(isLocale(lang));
    const copy: typeof original = lang === 'en' ? original : (await import('../src/handover/' + lang + '.ts')).default;
    assert.deepEqual(Object.keys(copy).sort(), Object.keys(original).sort());
    assert.equal(copy.steps.length, 4);
    const text = Object.values(copy).flat(2);
    assert.equal(text.length, 20);
    for (const line of text) assert.ok(line.trim() && !/[<>]|\.txt/.test(line), lang);
    const page = await handover(template, lang);
    assert.equal((page.match(/<article id="step-/g) ?? []).length, 4);
    assert.ok(page.includes('aria-current="page">' + languages[lang]));
    assert.doesNotMatch(page, /\{\{|undefined|community\.txt/);
  }
});

test('localized overviews open the English documents in the browser and retain data downloads', async () => {
  const { overview, locales } = await import('../discovery.ts');
  const template = await load('../index.html');
  for (const lang of locales) {
    const html = await overview(template, lang);
    assert.doesNotMatch(html, /href="[^"]*\.txt\b/i, lang);
    const links = html.match(/<a [^>]*href="\/(?:protocol|launch|license)\/"[^>]*>/g) ?? [];
    assert.equal(links.length, 4, lang);
    for (const link of links) {
      assert.match(link, /\shreflang="en"/, lang);
      assert.doesNotMatch(link, /\sdownload[\s=>]/i, lang);
    }
    assert.match(html, /href="\/protocol\/"[^>]*>[^<]+<\/a>/, lang);
    assert.match(html, /href="\/launch\/"[^>]*>[^<]+<\/a>/, lang);
    assert.match(html, /href="\/license\/"[^>]*>MIT<\/a>/, lang);
    for (const file of ['research.json', 'batch-cost.json']) assert.ok(html.includes('href="/' + file + '" download'), lang);
  }
});

test('every localized dataset identifies the project contributors and its published MIT license', async () => {
  const { overview, locales } = await import('../discovery.ts');
  const template = await load('../index.html');
  const license = await load('../../../LICENSE');
  assert.match(license, /^MIT License\s+Copyright \(c\) 2026 Qubitcent contributors/);
  for (const lang of locales) {
    const html = await overview(template, lang);
    const sections = [...html.matchAll(/<section[^>]*itemtype="https:\/\/schema\.org\/Dataset"[^>]*>([\s\S]*?)<\/section>/g)];
    assert.equal(sections.length, 1, lang);
    const data = sections[0]![1]!;
    const creator = data.match(/<div itemprop="creator" itemscope itemtype="https:\/\/schema\.org\/Organization"[^>]*>([\s\S]*?)<\/div>/);
    assert.ok(creator, lang);
    assert.match(creator[1]!, /itemprop="name" content="Qubitcent contributors"/, lang);
    assert.match(creator[1]!, /itemprop="url" href="https:\/\/qubitcent\.org\/"/, lang);
    assert.match(data, /<link itemprop="license" href="https:\/\/qubitcent\.org\/license\/">/, lang);
    assert.match(data, /itemprop="contentUrl" href="\/research\.json"/, lang);
    assert.match(data, /itemprop="description"[^>]*>[^<]+</, lang);
  }
});

test('operator links and preparation status match the public form and the offline evidence workflow', async () => {
  const page = await load('../index.html');
  const form = await load('../../../.github/ISSUE_TEMPLATE/testnet-operator.yml');
  const base = 'https://github.com/nopecube/qubitcent-public';
  assert.ok(page.includes('href="' + base + '/issues/new?template=testnet-operator.yml"'));
  assert.ok(form.includes(base + '/security/advisories/new'));
  assert.match(form, /This issue is public/);
  const guide = await load('../../../docs/testnet-join.md');
  for (const label of ['Resources and expected uptime', 'Staffed reset and recovery windows (UTC)']) {
    const field = form.split('  - type: textarea').find(part => part.includes('label: ' + label));
    assert.ok(field?.includes('required: true') && guide.includes('| ' + label + ' |'));
  }
  assert.doesNotMatch(form, /type: upload/);
  for (const name of ['testnet-operators', 'testnet-window']) {
    assert.ok(page.includes('href="' + base + '/blob/main/docs/' + name + '.md"'));
    const doc = await load('../../../docs/' + name + '.md');
    for (const match of doc.matchAll(/node (scripts\/testnet-[\w-]+\.ts)/g)) {
      assert.ok((await load('../../../' + match[1])).length > 0);
    }
  }
  assert.match(english.opIntro, /has not started/);
  assert.match(english.opLang, /await review/);
  assert.match(english.opKeys, /Wait for approval/);
  const { overview, locales } = await import('../discovery.ts');
  const status = JSON.parse(await load('../public/testnet-status.json'));
  for (const code of locales) {
    const html = await overview(page, code);
    const panel = html.split('<div class="campaign">')[1]!.split('</dl>')[0]!;
    assert.ok(panel.includes('href="' + status.evidence + '"'), code);
    assert.ok(panel.includes('datetime="' + status.reviewed + '" dir="ltr">' + status.reviewed + '</time>'), code);
    assert.deepEqual([...panel.matchAll(/<dd dir="ltr">([^<]+)<\/dd>/g)].map(m => m[1]), [
      status.verifiedPublicDays + ' / 30', status.approvedValidatorKeys + ' / 64', status.verifiedHttpsSources + ' / 2',
    ], code);
    const labels = code === 'en' ? english : (await import('../src/site-locales/' + code + '.ts')).default;
    for (const key of Object.keys(english).filter(k => /^op[A-Z]/.test(k))) assert.ok(labels[key]?.trim(), code + ' ' + key);
    assert.ok(panel.includes(labels.opVotes) && panel.includes(labels.opObservers), code);
    assert.match(labels.opObservers, /HTTPS/);
    assert.match(labels.opPlan, /30/);
    assert.match(labels.opWatch, /64/);
    assert.match(labels.opWatch, /120/);
  }
});

test('participation is available in every language before there is a network to connect to', async () => {
  const { testnet } = await import('../testnet.ts');
  const original = (await import('../src/testnet/en.ts')).default;
  const template = await load('../testnet/index.html');
  const status = JSON.parse(await load('../public/testnet-status.json'));
  const { sitemap } = await import('../discovery.ts');
  const docs = await load('../../../docs/testnet-join.md');
  const form = await load('../../../.github/ISSUE_TEMPLATE/testnet-operator.yml');
  assert.match(docs, /^### Example application$/m);
  for (const role of ['Validator', 'Independent read-only observer', 'Evidence reviewer']) {
    assert.ok(form.includes('- ' + role) && docs.includes('**' + role + '**'));
  }
  for (const code of Object.keys(languages)) {
    assert.ok(isLocale(code));
    const copy: typeof original = (await import('../src/testnet/' + code + '.ts')).default;
    assert.deepEqual(Object.keys(copy).sort(), Object.keys(original).sort());
    const page = await testnet(template, code);
    for (const value of Object.values(copy)) assert.ok(value.trim() && !/[<>]/.test(value), code);
    assert.ok(page.includes(copy.open) && page.includes(copy.closed), code);
    const rows = (html: string) => [...html.matchAll(/<dt>([^<]+)<\/dt><dd dir="ltr">([^<]+)<\/dd>/g)].map(m => m.slice(1));
    const verified = [
      [copy.operators, String(status.independentOperators)],
      [copy.sources, status.verifiedHttpsSources + ' / 2'],
      [copy.days, status.verifiedPublicDays + ' / 30'],
    ];
    assert.equal(new Set([copy.pendingValidators, copy.pendingObservers, copy.pendingReviewers]).size, 3, code);
    assert.deepEqual(rows(page), [
      [copy.pendingValidators, String(status.pendingValidatorApplications)],
      [copy.pendingObservers, String(status.pendingObserverApplications)],
      [copy.pendingReviewers, String(status.pendingReviewerApplications)],
      ...verified,
    ], code);
    // Equal pending counts could conceal a cross-wired role or an accidental change to verified totals.
    const sample = await testnet(template, code, JSON.stringify({
      ...status, pendingValidatorApplications: 2, pendingObserverApplications: 3, pendingReviewerApplications: 5,
    }));
    assert.deepEqual(rows(sample), [
      [copy.pendingValidators, '2'], [copy.pendingObservers, '3'], [copy.pendingReviewers, '5'], ...verified,
    ], code);
    assert.ok(page.includes('datetime="' + status.reviewed + '"'), code);
    assert.ok(sitemap.includes('testnet/</loc><lastmod>' + status.reviewed + '</lastmod>'), code);
    assert.equal((page.match(/href="#apply"/g) ?? []).length, 3);
    assert.ok(page.includes('docs/testnet-join.md#example-application'));
    assert.equal(page.split('href="/wallet.html?lang=' + code + '"').length - 1, 2);
    const wallet: { demoStart: string } = (await import('../src/wallet-locales/' + code + '.ts')).default;
    assert.equal(copy.tryIt, wallet.demoStart, code);
    if (code === 'tr') assert.equal(copy.tryIt, 'Ödeme simülasyonunu test et');
    assert.ok(page.includes('blob/main/SECURITY.md'));
    assert.doesNotMatch(page, /<form|<input|<script|localhost|127\.0\.0\.1/);
    assert.match(page, /0 \/ 30<\/dd>/);
    assert.match(page, /0 \/ 2<\/dd>/);
  }
});

test('the closed testnet snapshot links the completed drill without publishing its private record', async () => {
  const { preparation } = await import('../testnet.ts');
  const status = preparation(await load('../public/testnet-status.json'));
  const report = await load('../../../docs/testnet-status.md');
  const policy = await load('../../../SECURITY.md');
  assert.equal(status.confidentialReportingVerified, true);
  assert.equal(status.reportingDrillDate, '2026-12-14');
  assert.match(report, /Private reporting drill completed · 14 December 2026/);
  assert.match(policy, /Delivery drill · 14 December 2026/);
  assert.doesNotMatch([report, policy, JSON.stringify(status)].join('\n'), /GHSA-[a-z0-9-]+/i);
  assert.match(report, /0 of 30 UTC days verified/);
  assert.equal(status.publicConnections, 'closed');
});

test('the recruitment snapshot cannot advertise a connection, real value or a running study', async () => {
  const { preparation } = await import('../testnet.ts');
  const status = preparation(await load('../public/testnet-status.json'));
  const report = await load('../../../docs/testnet-status.md');
  const reviewed = new Date(status.reviewed).toLocaleDateString('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
  assert.ok(report.includes('**' + reviewed + ' (UTC)'));
  const applications = report.split('## Applications under review')[1]!.split('\n## ')[0]!;
  assert.deepEqual([...applications.matchAll(/^\| ([^|]+) \| (\d+) \|/gm)].map(m => m.slice(1)), [
    ['Validator', String(status.pendingValidatorApplications)],
    ['Read-only observer', String(status.pendingObserverApplications)],
    ['Evidence reviewer', String(status.pendingReviewerApplications)],
  ]);
  assert.ok(report.includes(status.independentOperators + ' independent operators'));
  assert.ok(report.includes(status.approvedValidatorKeys + ' approved validator keys'));
  assert.ok(report.includes(status.verifiedHttpsSources + ' of 2 verified'));
  for (const patch of [
    { applications: 'closed' }, { publicConnections: 'open' }, { endpoints: ['https://example.org'] },
    { realValue: true }, { verifiedPublicDays: 1 }, { openingDecision: 'approved' }, { publicChainId: 'candidate' },
    { approvedValidatorKeys: 65 }, { verifiedHttpsSources: 3 }, { approvedValidatorKeys: '1' },
    { independentOperators: -1 }, { reviewed: '2026-02-30' }, { confidentialReportingVerified: false },
    { confidentialReportingVerified: 'true' }, { confidentialReportingVerified: undefined },
    { reportingDrillDate: undefined }, { reportingDrillDate: '2026-12-15' }, { reviewed: '2026-12-13' },
  ]) assert.throws(() => preparation(JSON.stringify({ ...status, ...patch })));
});

test('the public status file rejects extra fields and conflicting values before it can ship', async () => {
  const { preparation } = await import('../testnet.ts');
  const source = await load('../public/testnet-status.json');
  const status = preparation(source);
  assert.deepEqual(preparation(JSON.stringify(status)), status);
  assert.deepEqual(preparation(source.replace(/\r?\n/g, '\r\n')), status);
  for (const field of ['pendingValidatorApplications', 'pendingObserverApplications', 'pendingReviewerApplications']) {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', true, null, undefined]) {
      assert.throws(() => preparation(JSON.stringify({ ...status, [field]: value })), field);
    }
    assert.throws(() => preparation('{"' + field + '":2,' + JSON.stringify(status).slice(1)), field);
  }
  for (const extra of ['localCheckpoint', 'operatorContact', 'rpcUrl', '__proto__', 'pendingOperatorApplications']) {
    assert.throws(() => preparation(JSON.stringify({ ...status, [extra]: 'unreviewed' })));
  }
  for (const conflict of ['"realValue":true', '"endpoints":["unreviewed"]', '"publicConnections":"open"']) {
    assert.throws(() => preparation('{' + conflict + ',' + source.slice(1)));
  }
});

test('every local setup link explains how to open the wallet on the local origin', async () => {
  const { overview } = await import('../discovery.ts');
  const template = await load('../index.html');
  for (const lang of Object.keys(languages)) {
    assert.ok(isLocale(lang));
    const page = await overview(template, lang);
    const setup = page.split('id="setup">')[1].split('</section>')[0];
    assert.ok(setup.includes('href="https://github.com/nopecube/qubitcent-public#run-it-locally"'), lang);
    assert.match(setup, /data-t="setupGuide">[^<]+<\/a>/);
    assert.doesNotMatch(setup, /undefined|href="\/wallet|127\.0\.0\.1|GET \/trust-root/);
    assert.ok(setup.includes('<code>npm run web:dev</code>'), lang);
  }
});

test('public feedback uses the same published topic across the website, issue chooser and guides', async () => {
  const topic = 'https://bitcointalk.org/index.php?topic=5602770.0';
  const files = ['README.md', 'CONTRIBUTING.md', 'docs/testnet-join.md', 'docs/i18n/README.md',
    '.github/ISSUE_TEMPLATE/config.yml'];
  for (const code of Object.keys(languages)) {
    if (code !== 'en') files.push('docs/i18n/' + code + '.md');
    const catalog: typeof english = (await import('../src/site-locales/' + code + '.ts')).default;
    assert.match(catalog.forumLabel, /Bitcointalk/, code);
    assert.ok(catalog.forumPrompt.trim(), code);
  }
  for (const file of files) {
    const document = await load('../../../' + file);
    assert.equal(document.split(topic).length, 2, file);
  }
  const application = await load('../../../.github/ISSUE_TEMPLATE/testnet-operator.yml');
  assert.ok(!application.includes(topic));
});

test('the private trial reports activity gaps separately from duration and wallet checks', async () => {
  const report = await load('../public/network-performance/index.html');
  const evidence = JSON.parse(await load('../../../docs/network-performance.json'));
  const trial = evidence.long.find((r: { run: number }) => r.run === 43);
  const { mac, windows, verifiedPublicDays } = trial.loadMinutesUTC;
  assert.equal(verifiedPublicDays, 0);
  assert.equal(mac.empty, 6);
  assert.equal(windows.empty, 6);
  assert.match(report, /six UTC minutes without a load transfer/);
  assert.ok(report.includes(mac.longestActiveSequence + ' on macOS and ' + windows.longestActiveSequence + ' on Windows'));
  assert.match(report, /1,440 consecutive minutes/);
  assert.ok(report.includes(trial.receipts.toLocaleString('en-US')));
  assert.match(report, /id="checkpoint"/);
  assert.match(report, /testnet-status.md#local-rehearsal-results/);
  assert.match(await load('../../../docs/testnet-status.md'), /## Local rehearsal results/);
});

test('local recovery reports distinguish checkpoint coverage, browser replay and voting rights', async () => {
  const html = await load('../public/network-performance/index.html');
  const record = await load('../../../docs/testnet-status.md');
  const renewal = 3737 - 3028 + 1;
  for (const source of [html.replace(/<[^>]+>/g, ' '), record]) {
    const text = source.replace(/\s+/g, ' ');
    assert.ok(text.includes('132 consecutive signed headers') || text.includes('132 headers'));
    assert.ok(text.includes('from height 3,028 to 3,737'));
    assert.ok(text.includes(renewal + ' consecutive headers'));
    assert.ok(text.includes('we replayed the earlier checkpoint'));
    assert.ok(text.includes('The browser did not stay open for six hours'));
    assert.ok(text.includes('exactly two thirds'));
    for (const ms of [44094, 12018, 14040, 5022, 6017]) assert.ok(text.includes((ms / 1000).toFixed(3) + ' s'));
    assert.ok(text.includes('height 144') && text.includes('301'));
  }
  assert.ok(html.includes('testnet-status.md#four-processes-and-three-active-keys'));
  assert.ok(record.includes('### Four processes and three active keys'));
});

test('follow-up timing separates matching the old tip from agreeing above it', async () => {
  const html = await load('../public/network-performance/index.html');
  const data = JSON.parse(await load('../../../docs/local-recovery.json'));
  const report = await load('../../../docs/network-performance.md');
  assert.equal(data.verifiedPublicDays, 0);
  assert.equal(data.trials.length, 3);
  for (const row of data.trials) {
    assert.equal(row.minimumCommitKeys, 3);
    assert.ok(Math.max(...row.activeKeysBySide) < row.minimumCommitKeys);
    assert.ok(row.matchingHeight > Math.max(...row.splitHeights));
    assert.ok(row.matchingHeight <= row.verifiedArchiveCommits);
    assert.match(row.matchingHeaderHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(row.changes.at(-1).slice(1), Array(4).fill(row.matchingHeight));
    assert.ok(report.includes((row.matchingHeaderMs / 1000).toFixed(3) + ' s'));
  }
  const long = data.trials.find((r: { name: string }) => r.name === 'long');
  const caughtUp = long.changes.find((r: number[]) => r.slice(1).every(h => h === Math.max(...long.splitHeights)));
  const matched = long.changes.at(-1)[0];
  assert.equal(matched - caughtUp[0], 45242);
  for (const ms of [caughtUp[0], matched - caughtUp[0], matched, long.matchingHeaderMs]) {
    assert.ok(html.includes((ms / 1000).toFixed(3) + ' s'));
  }
});
