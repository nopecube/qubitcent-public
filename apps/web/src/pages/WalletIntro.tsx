import { lazy, Suspense, useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { formatAmount, parseAmount } from '@qubitcent/wallet';
import { emptyDraft, updateDraft } from '../lib/wallet-text.ts';
import type { Translate } from '../lib/wallet-text.ts';
import { initialBalance, practiceFee, practiceQuote, practiceStep, startPractice } from '../lib/practice.ts';

const amounts = ['1', '2', '5'].map(value => parseAmount(value));
const TransferTrace = lazy(() => import('./TransferTrace.tsx').catch(() => ({
  default: ({ t, onCancel }: { t: Translate; onCancel: () => void }) => <div className="w-trace">
    <p role="alert">{t('flowFailure')}</p><button onClick={onCancel}>{t('cancel')}</button>
  </div>,
})));

function BalanceArc({ total }: { total: bigint }) {
  const extent = total * 10_000n / initialBalance;
  return <svg className="w-meter" aria-hidden="true" viewBox="0 0 360 182" fill="none">
    <defs>
      <linearGradient id="dial-metal" x1="0" y1="0" x2="1" y2=".25">
        <stop stopColor="#515861"/><stop offset=".27" stopColor="#b8c2cd"/>
        <stop offset=".54" stopColor="#f2f7ff"/><stop offset=".75" stopColor="#939ea9"/>
        <stop offset="1" stopColor="#454d57"/>
      </linearGradient>
      <linearGradient id="dial-copper">
        <stop stopColor="#f05220"/><stop offset=".42" stopColor="#ff8c43"/>
        <stop offset=".62" stopColor="#ffc183"/><stop offset="1" stopColor="#ff642a"/>
      </linearGradient>
    </defs>
    <path d="M5 177a175 175 0 0 1 350 0" stroke="url(#dial-metal)" opacity=".48"/>
    <path d="M15 177a165 165 0 0 1 330 0" pathLength="100" stroke="#a9b3c1" strokeDasharray=".2 1.8" strokeWidth="6"/>
    <path d="M15 177a165 165 0 0 1 330 0" pathLength="100" stroke="#eff4fa" strokeDasharray=".36 9.64" strokeDashoffset=".16" strokeWidth="13"/>
    <path d="M33 177a147 147 0 0 1 294 0" stroke="#0c0d0f" strokeWidth="16"/>
    <path d="M33 177a147 147 0 0 1 294 0" stroke="url(#dial-metal)" opacity=".39" strokeWidth="11"/>
    <path className="w-arc" d="M33 177a147 147 0 0 1 294 0" stroke="url(#dial-copper)" strokeWidth="11"
      pathLength="10000" strokeDasharray={String(extent) + ' 10000'} />
    <path d="M45 177a135 135 0 0 1 270 0" stroke="url(#dial-metal)" opacity=".32"/>
  </svg>;
}

export function WalletIntro({ t }: { t: Translate }) {
  const [state, dispatch] = useReducer(practiceStep, startPractice);
  const [draft, setDraft] = useState(() => updateDraft(emptyDraft, '1', t));
  const [invalid, setInvalid] = useState(false);
  const [tracing, setTracing] = useState(false);
  const settle = useCallback(() => dispatch({ type: 'confirm' }), []);
  const title = useRef<HTMLHeadingElement>(null);
  const step = state.step;
  const previous = useRef(step);
  useEffect(() => {
    if (previous.current !== step && step !== 'done') title.current?.focus();
    previous.current = step;
  }, [step]);
  const quote = step === 'edit' ? practiceQuote(state.balance, draft) : state.quote;
  const text = (amount: bigint) => <bdi dir="ltr">{t.amount(amount)} tQC</bdi>;
  const phase = step === 'edit' ? 1 : step === 'review' ? 2 : 3;
  function restart(reset: boolean) {
    setTracing(false);
    const available = reset ? initialBalance : state.balance;
    const suggested = available < amounts[0] + practiceFee ? available - practiceFee : amounts[0];
    setDraft(updateDraft(emptyDraft, formatAmount(suggested).replace('.', t.decimal), t));
    setInvalid(false);
    dispatch({ type: reset ? 'reset' : 'another' });
  }
  return <div className="w-start w-practice" id="simulation">
    {tracing && step !== 'edit' && <Suspense fallback={<p role="status">{t('flowEncode')}</p>}>
      <TransferTrace quote={state.quote} t={t} settled={step === 'done'} onSettle={settle}
        onCancel={() => { setTracing(false); requestAnimationFrame(() => title.current?.focus()); }} />
    </Suspense>}
    <section className="w-example" aria-labelledby="example-title" hidden={tracing && step === 'review'}>
      <h2 id="example-title">{t('demoTitle')}</h2>
      <div className="w-result">
        <BalanceArc total={state.balance} />
        <dl className="w-figures w-readout">
          <dt>{t('demoBalance')}</dt>
          <dd id="practice-balance" dir="ltr" data-long={t.amount(state.balance).length > 6}>{t.amount(state.balance)} <span>tQC</span></dd>
        </dl>
      </div>
      <div className="w-split" id="practice-split">
        <div className="w-split-bar" aria-hidden="true">
          {quote && [quote.amount, practiceFee, quote.after].map((value, i) =>
            <i key={i} style={{ flexGrow: Number(value) }}/>)}
        </div>
        <dl>
          <div><dt>{t('demoCredit')}</dt><dd>{quote ? text(quote.amount) : '—'}</dd></div>
          <div><dt>{t('demoFee')}</dt><dd>{text(practiceFee)}</dd></div>
          <div><dt>{t('demoAfter')}</dt><dd>{quote ? text(quote.after) : '—'}</dd></div>
        </dl>
      </div>
      <p>{t('demoInfo')}</p>
    </section>
    <section className="w-paths" aria-labelledby="practice-heading" hidden={tracing && step === 'review'}>
      <div>
        <div className="w-phase" aria-hidden="true">
          <bdi dir="ltr">0{phase} / 03</bdi>
          {[1, 2, 3].map(n => <i key={n} data-active={n <= phase}/>)}
        </div>
        <h2 id="practice-heading" ref={title} tabIndex={-1}>
          {t(step === 'edit' ? 'demoStart' : step === 'review' ? 'demoReview' : 'demoSuccess')}
        </h2>
      </div>
      <p role="status">{t(step === 'edit' ? 'demoStory' : step === 'review' ? 'demoCheck' : 'demoNone')}</p>
      <div className="w-payee"><span aria-hidden="true">A</span><div><small>{t('demoRecipient')}</small><strong>Alex</strong></div></div>
      {step === 'edit' ? <form className="w-stack" autoComplete="off" onSubmit={e => {
        e.preventDefault();
        if (!quote) { setInvalid(true); return; }
        dispatch({ type: 'review', draft });
      }}>
        <label>{t('demoAmount')}
          <input dir="ltr" id="practice-amount" inputMode="decimal" maxLength={32} value={draft.raw}
            aria-invalid={invalid} aria-describedby="practice-note" onChange={e => {
              setDraft(updateDraft(draft, e.target.value, t)); setInvalid(false);
            }}/>
        </label>
        <div className="w-presets" role="group" aria-label={t('amount')}>
          {amounts.map(value => <button type="button" key={String(value)} dir="ltr" disabled={value + practiceFee > state.balance}
            aria-pressed={value === quote?.amount} onClick={() => {
              setDraft(updateDraft(emptyDraft, t.amount(value), t)); setInvalid(false);
            }}>{t.amount(value)} tQC</button>)}
        </div>
        <div className="w-preview" id="practice-note" role="status">
          {invalid ? <span className="w-error">{t('demoInvalid', { max: t.amount(state.balance - practiceFee) })}</span> :
            <><span>{t('demoFee')}</span>{text(practiceFee)}
              {quote && <div><span>{t('demoAfter')}</span>{text(quote.after)}</div>}</>}
        </div>
        <div className="w-practice-actions">
          <button id="practice-review">{t('demoReview')}</button>
          {state.balance !== initialBalance && <button id="practice-reset" type="button" className="w-secondary" onClick={() => restart(true)}>{t('demoReset')}</button>}
        </div>
      </form> : <>
        <dl className="w-receipt" id="practice-receipt">
          <div><dt>{t('demoBefore')}</dt><dd>{text(state.quote.before)}</dd></div>
          <div><dt>{t('demoCredit')}</dt><dd>{text(state.quote.amount)}</dd></div>
          <div><dt>{t('demoFee')}</dt><dd>{text(practiceFee)}</dd></div>
          <div><dt>{t('demoDebit')}</dt><dd>{text(state.quote.total)}</dd></div>
          <div><dt>{t('demoAfter')}</dt><dd>{text(state.quote.after)}</dd></div>
        </dl>
        {step === 'review' ? <div className="w-practice-actions">
          <button id="practice-confirm" onClick={() => setTracing(true)}>{t('demoConfirm')}</button>
          <button id="practice-back" className="w-secondary" onClick={() => dispatch({ type: 'back' })}>{t('demoBack')}</button>
        </div> : <>
          <div className="w-practice-actions">
            {state.balance > practiceFee && <button id="practice-another" onClick={() => restart(false)}>{t('demoAnother')}</button>}
            <button id="practice-reset" className="w-secondary" onClick={() => restart(true)}>{t('demoReset')}</button>
          </div>
        </>}
      </>}
    </section>
    <section className="w-protection" aria-labelledby="practice-protection">
      <div>
        <h2 id="practice-protection">{t('demoProtection')}</h2>
        <p>{t('demoExplain')}</p>
      </div>
      <div>
        <details open>
          <summary>{t('demoChange')}</summary>
          <p>{t('demoSign')}</p>
          <p className="w-caution">{t('demoNoneHint')}</p>
        </details>
        <details>
          <summary>{t('demoRepeat')}</summary>
          <p>{t('demoSequence')}</p>
        </details>
        <details>
          <summary>{t('demoFinal')}</summary>
          <p>{t('demoVotes')}</p>
        </details>
      </div>
    </section>
  </div>;
}
