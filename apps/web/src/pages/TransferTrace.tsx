import { useEffect, useRef, useState } from 'react';
import type { Translate } from '../lib/wallet-text.ts';
import type { ProofEvent } from '../lib/practice-proof.ts';
import { practiceFee, type PracticeQuote } from '../lib/practice.ts';
import { countVotes, nextVoter, recordProof, required, voters, type Trace } from '../lib/practice-trace.ts';
import './transfer-trace.css';

interface Props {
  t: Translate;
  quote: PracticeQuote;
  settled: boolean;
  onSettle: () => void;
  onCancel: () => void;
}

function useProof(quote: PracticeQuote) {
  const [trace, setTrace] = useState<Trace>({});
  useEffect(() => {
    let active = true;
    let worker: Worker | undefined;
    let log: Trace = {};
    const timer = setTimeout(fail, 120_000);
    function stop() {
      active = false;
      clearTimeout(timer);
      worker?.terminate();
    }
    function fail() {
      if (!active) return;
      stop();
      setTrace({ error: true });
    }
    try {
      worker = new Worker(new URL('../workers/practice.worker.ts', import.meta.url), { type: 'module' });
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = (event: MessageEvent<ProofEvent>) => {
        if (!active) return;
        log = recordProof(log, event.data, quote);
        if (log.error || log.verified) stop();
        setTrace(log);
      };
      worker.postMessage({ amount: quote.amount, before: quote.before, fee: practiceFee });
    } catch { fail(); }
    return stop;
  }, [quote]);
  return trace;
}

// The paths illustrate data movement. Only the proof worker can complete the left side.
function Route({ d, active, passed }: { d: string; active: boolean; passed: boolean }) {
  return <>
    <path d={d} className={passed ? 'trace-lit' : ''}/>
    {active && <path className="trace-stream" d={d} pathLength="100" />}
  </>;
}

function Circuit({ phase, votes, next, online }: { phase: number; votes: number; next?: number; online: number }) {
  return <div className="trace-circuit" aria-hidden="true" dir="ltr">
    <svg viewBox="0 0 370 184" role="presentation">
      <g className="trace-lines">
        {[-1, 1].map(sign => <g key={sign}>
          <Route d={'M61 92 C90 92 78 ' + (92 + sign*46) + ' 111 ' + (92 + sign*46)} active={phase === 1} passed={phase >= 2}/>
          <Route d={'M245 ' + (92 + sign*46) + ' C278 ' + (92 + sign*46) + ' 262 92 299 92'} active={phase === 2} passed={phase >= 3}/>
        </g>)}
      </g>
      <g transform="translate(35 92)" className={phase === 0 ? 'trace-active' : 'trace-ok'}>
        <rect x="-23" y="-26" width="46" height="52" rx="7"/>
        <path d="M-11 -12H6L12 -6V13H-11Z M5 -12V-5H12 M-5 1H6 M-5 7H3"/>
        <text y="47">QCE-1</text>
      </g>
      {['ML-DSA-65', 'SLH-DSA-SHA2-192s'].map((label,i) =>
        <g key={label} transform={'translate(178 ' + (46 + i*92) + ')'} className={phase >= 2 ? 'trace-ok' : phase === 1 ? 'trace-active' : ''}>
          <rect x="-67" y="-23" width="134" height="46" rx="9"/>
          <text y="5">{label}</text>
        </g>)}
      <g transform="translate(326 92)" className={phase >= 3 ? 'trace-ok' : phase === 2 ? 'trace-active' : ''}>
        <path className="trace-chip" d="M0 -31 27 -15V15L0 31 -27 15V-15Z"/>
        <path d={phase >= 3 ? 'M-12 0 -4 8 13 -10' : 'M-10 -6H10 M-10 0H10 M-10 6H5'}/>
        <text y="51">{phase >= 3 ? '2/2' : 'σA + σB'}</text>
      </g>
    </svg>
    <svg viewBox="0 0 370 184" role="presentation">
      {voters.map((bit, i) => {
        const y = 26 + 44 * i;
        const voted = Boolean(votes & bit);
        return <g key={bit}>
          <g className="trace-lines">
            <Route d={'M62 92 C101 92 92 ' + y + ' 148 ' + y} active={bit===next} passed={voted}/>
            <Route d={'M184 ' + y + ' C242 ' + y + ' 231 92 286 92'} active={bit===next} passed={voted}/>
          </g>
          <g className={voted ? 'trace-ok' : bit===next ? 'trace-active' : online & bit ? '' : 'trace-down'}>
            <circle cx="166" cy={y} r="17"/><text x="166" y={y+4}>{online & bit ? 'V'+(i+1) : '×'}</text>
          </g>
        </g>;
      })}
      <g transform="translate(37 92)" className={phase>=3 ? 'trace-ok' : ''}>
        <rect x="-25" y="-25" width="50" height="50" rx="8"/>
        <path d="M0 -15V-3 M-14 11V-3H14V11 M-17 11H-11V17H-17Z M11 11H17V17H11Z"/>
        <text y="48">H1</text>
      </g>
      <g transform="translate(319 92)" className={phase===4 ? 'trace-ok' : phase===3 ? 'trace-active' : ''}>
        <circle r="33"/><text y="5" className="trace-count">{countVotes(votes)}/4</text>
        <text y="55">&gt; 2/3</text>
      </g>
    </svg>
  </div>;
}

export default function TransferTrace({ t, quote, settled, onSettle, onCancel }: Props) {
  const trace = useProof(quote);
  const [phase, setPhase] = useState(0);
  const [online, setOnline] = useState(0b1111);
  const [votes, setVotes] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousRun = useRef({ online, votes });
  const next = phase === 3 ? nextVoter(trace, online, votes) : undefined;
  const ready = [trace.encoded, trace.signed, trace.verified][phase];
  const complete = phase === 4;
  const waiting = phase === 3 && !next && countVotes(votes) < required;
  const label = trace.error ? 'flowFailure' : waiting ? 'flowWait' :
    (['flowEncode','flowSign','flowVerify','flowVote','flowDone'] as const)[phase]!;
  function showTrace() {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: 'start' });
  }
  useEffect(showTrace, []);
  // Minimum dwell time only paces the presentation. No timer stands in for a proof.
  useEffect(() => {
    if (trace.error || (!ready && next === undefined)) return;
    const timer = setTimeout(() => {
      if (next !== undefined) setVotes(previous => previous | next);
      else setPhase(p => p + 1);
    }, next !== undefined ? 720 : 950);
    return () => clearTimeout(timer);
  }, [ready, next, trace.error]);
  useEffect(() => {
    if (phase === 3 && trace.verified && countVotes(votes) >= required) {
      setPhase(4);
      if (!settled) onSettle();
    }
  }, [phase, votes, trace.verified, onSettle, settled]);

  function replay() {
    previousRun.current = { online, votes };
    setVotes(0);
    setPhase(0);
    showTrace();
  }
  function cancel() {
    if (!settled) return onCancel();
    setOnline(previousRun.current.online);
    setVotes(previousRun.current.votes);
    setPhase(4);
    showTrace();
  }
  return <section className="w-trace" aria-labelledby="trace-title" data-phase={trace.error ? 'error' : waiting ? 'waiting' : phase}>
    <header>
      <h2 id="trace-title" ref={heading} tabIndex={-1}>{t('flowTitle')}</h2>
      <span dir="ltr">{t.amount(quote.amount)} tQC → Alex</span>
    </header>
    <div className="trace-stage">
      <div className="trace-head">
        <span dir="ltr">{'0'+(phase+1)} / 05</span>
        <strong role="status">{t(label)}</strong>
      </div>
      {!trace.error && <>
        <div className="trace-legend">
          <span>{t('flowLocal')}</span>
          <span>{t('flowModel')}</span>
        </div>
        <Circuit phase={phase} votes={votes} next={next} online={online}/>
        <div className="trace-payload" dir="ltr">
          <span>QCE-1 <b>{phase>=1 && trace.encoded ? trace.encoded.messageBytes+' B' : '…'}</b></span>
          <span>σA <b>{phase>=2 && trace.signed ? trace.signed.sigABytes+' B' : '…'}</b></span>
          <span>σB <b>{phase>=2 && trace.signed ? trace.signed.sigBBytes+' B' : '…'}</b></span>
          <span>SEQ <b>{phase>=3 ? '0 → 1' : '0'}</b></span>
        </div>
      </>}
    </div>
    {!trace.error && <div className="trace-grid">
      <div>
        <h3>{t('flowLocal')}</h3>
        <p>{t('flowKeys')}</p>
        {phase>=3 && trace.verified && <div className="trace-check" dir="ltr">✓ ML-DSA-65 + SLH-DSA-SHA2-192s<br/>✓ SEQ 0 → 1 · E_SEQ</div>}
      </div>
      <div>
        <h3>{t('flowModel')} <bdi dir="ltr">{countVotes(votes)}/4</bdi></h3>
        <p>{t('flowRule')}</p>
        <div className="trace-voters">
          {voters.map((bit,i) => {
            const connected = Boolean(online & bit);
            const voted = Boolean(votes & bit);
            return <button type="button" key={bit} aria-pressed={connected}
              aria-label={t('flowValidator')+' '+(i+1)+' · '+t(connected ? 'flowOnline' : 'flowOffline')}
              disabled={voted || complete} data-voted={voted}
              onClick={() => setOnline(mask => mask ^ bit)}>
              <span aria-hidden="true">{voted ? '✓' : connected ? '●' : '×'}</span> V{i+1}
            </button>;
          })}
        </div>
      </div>
    </div>}
    {trace.verified && trace.signed && <details hidden={phase < 3} className="trace-proof">
      <summary>{t('flowDetails')}</summary>
      <dl>
        <dt>{t('txId')} · SHA3-384</dt><dd><code dir="ltr">{trace.verified.txId}</code></dd>
        <dt>{t('flowRoot')} · SHA-256</dt><dd><code dir="ltr">{trace.verified.root}</code></dd>
        <dt>{t('flowBytes')}</dt><dd dir="ltr">{trace.signed.wireBytes} B = 256 + 2 + {trace.signed.sigABytes} + {trace.signed.sigBBytes} + 1</dd>
        <dt>{t('demoFee')}</dt><dd dir="ltr">10 000 + 10 × {trace.signed.wireBytes} + 200 000 + 2 × 50 000 = {String(trace.verified.fee)}<br/>{t.amount(trace.verified.fee)} tQC</dd>
      </dl>
      <p>{t('flowFee')}</p><p>{t('flowProof')}</p>
      <p>{t('demoSequence')}</p>
    </details>}
    <div className="trace-actions">
      {complete ? <button type="button" className="w-secondary" id="trace-replay" onClick={replay}>{t('flowReplay')}</button>
        : <button type="button" id="trace-cancel" className="w-secondary" onClick={cancel}>{t('cancel')}</button>}
    </div>
  </section>;
}
