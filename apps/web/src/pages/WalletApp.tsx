import { useEffect, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import { accountIdOf, decodeAddress, encodeAddress, fromHex, hex, paramsFromJson } from '@qubitcent/core';
import type { Bytes, SuiteKeys } from '@qubitcent/core';
import { backupPasswordLongEnough, formatAmount, NodeClient, walletPolicy } from '@qubitcent/wallet';
import type { TransferReview, WalletVerificationOptions } from '@qubitcent/wallet';
import { emptyDraft, parseDraft, updateDraft, WalletError } from '../lib/wallet-text.ts';
import type { Translate, WalletMessage } from '../lib/wallet-text.ts';
import { signInWorker } from '../lib/sign-in-worker.ts';
import {
  allowTestWallet, backupFileName, checkSettings, clearSecrets, matchesPolicy, nextPaymentHeight, pause, paymentExpiry, ProofGuard, readNetwork, storageKey, walletFetch,
} from '../lib/wallet-session.ts';
import type { AccountProof, Network } from '../lib/wallet-session.ts';
import { discoverLocalNetwork, isLocalPage } from '../lib/local-devnet.ts';
import { WalletIntro } from './WalletIntro.tsx';

type WalletCrypto = typeof import('../lib/wallet-crypto.ts');
let cryptoChunk: Promise<WalletCrypto> | null = null;
/** Loads signing and verification on first use. A failed download is retried on the next action. */
function walletCrypto(): Promise<WalletCrypto> {
  cryptoChunk ??= import('../lib/wallet-crypto.ts').catch((error: unknown) => {
    cryptoChunk = null;
    throw error;
  });
  return cryptoChunk;
}
type Session = { options: WalletVerificationOptions; client: NodeClient; guard: ProofGuard; writable: boolean };
type ActiveWallet = { keys: SuiteKeys; accountId: Bytes; policyEpoch: number };
type Review = { decoded: TransferReview; proof: AccountProof };
type Operation = 'network' | 'wallet' | 'send' | 'receipt' | 'observer';
type Feedback = { section: Operation; text: WalletMessage; error?: boolean };

function download(name: string, value: string) {
  const url = URL.createObjectURL(new Blob([value], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// Keep format requirements visible during entry, even on narrow screens.
function GuidedInput({ id, label, hint, ...props }: ComponentPropsWithoutRef<'input'> & {
  id: string; label: string; hint: string;
}) {
  return <div className="w-field">
    <label htmlFor={id}>{label}</label>
    <small id={id + '-hint'}>{hint}</small>
    <input {...props} id={id} aria-describedby={id + '-hint'} />
  </div>;
}

function BackupFiles({ t, verifying, disabled, onOpen }: {
  t: Translate;
  verifying: boolean;
  disabled: boolean;
  onOpen: (a: File, b: File, password: string) => Promise<void>;
}) {
  const [a, setA] = useState<File | null>(null);
  const [b, setB] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  return <form className="w-stack" onSubmit={e => {
    e.preventDefault();
    if (a && b && password && !disabled) {
      void onOpen(a, b, password);
      setPassword('');
    }
  }}>
    <p>{verifying ? t('recoveryText') : t('localOnly')}</p>
    <div className="w-row">
      <label>{t('chooseFile', { part: 'A' })}
        <input type="file" accept="application/json,.json" disabled={disabled} onChange={e => setA(e.target.files?.[0] ?? null)} />
      </label>
      <label>{t('chooseFile', { part: 'B' })}
        <input type="file" accept="application/json,.json" disabled={disabled} onChange={e => setB(e.target.files?.[0] ?? null)} />
      </label>
    </div>
    <label>{t('password')}
      <input dir="auto" type="password" autoComplete="current-password" value={password} required disabled={disabled}
        onChange={e => setPassword(e.target.value)} placeholder={t('passwordHint')} />
    </label>
    <button className="w-secondary" disabled={!a || !b || !password || disabled}>
      {verifying ? t('verifyFiles') : t('restore')}
    </button>
  </form>;
}

function SetupGuide({ t }: { t: Translate }) {
  return <aside className="w-guide">
    <svg className="w-diagram" viewBox="0 0 300 112" aria-hidden="true" fill="none">
      <g stroke="currentColor" strokeWidth="1.25">
        <path d="M26 24h61c54 0 38 32 95 32h75M26 88h61c54 0 38-32 95-32" />
        <circle cx="19" cy="24" r="7" /><circle cx="19" cy="88" r="7" />
        <circle cx="267" cy="56" r="30" opacity=".2" />
        <circle cx="267" cy="56" r="46" opacity=".1" />
      </g>
      <circle cx="267" cy="56" r="18" fill="#ef4724" />
      <path d="m260 56 5 5 10-10" stroke="white" strokeWidth="2.5" />
    </svg>
    <h2>{t('why')}</h2>
    <p>{t('whyText')}</p>
    <ol>
      <li><b>{t('getDetails')}</b><p>{t('detailsText')}</p></li>
      <li><b>{t('checkNodes')}</b><p>{t('nodesText')}</p></li>
      <li><b>{t('choose')}</b><p>{t('chooseText')}</p></li>
    </ol>
  </aside>;
}

export function WalletApp({ t }: { t: Translate }) {
  const [network, setNetwork] = useState<Network>(readNetwork);
  const [session, setSession] = useState<Session | null>(null);
  const [wallet, setWallet] = useState<ActiveWallet | null>(null);
  const [backupsVerified, setBackupsVerified] = useState(false);
  const [backupPassword, setBackupPassword] = useState('');
  const [lastExport, setLastExport] = useState<'A' | 'B' | null>(null);
  const [balance, setBalance] = useState<AccountProof | null>(null);
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState(emptyDraft);
  const [maxFee, setMaxFee] = useState(emptyDraft);
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<{ id: string; accepted: boolean } | null>(null);
  const [receiptQuery, setReceiptQuery] = useState('');
  const [receipt, setReceipt] = useState<Awaited<ReturnType<WalletCrypto['verifyWalletReceipt']>> | null>(null);
  const [observerQuery, setObserverQuery] = useState('');
  const [observed, setObserved] = useState<AccountProof | null>(null);
  const [busy, setBusy] = useState(false);
  const [broadcasting, setBroadcasting] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const lifetime = useRef(new AbortController());
  const activeKeys = useRef<SuiteKeys | null>(null);
  const running = useRef(false);
  const advanced = useRef<HTMLDetailsElement>(null);
  const [suggested, setSuggested] = useState(false);
  const localPage = isLocalPage(window.location.origin);
  const connectedName = useRef<HTMLHeadingElement>(null);

  function invalidate() {
    lifetime.current.abort();
    clearSecrets(activeKeys.current);
    activeKeys.current = null;
    lifetime.current = new AbortController();
    running.current = false;
  }

  function reset() {
    invalidate();
    setSuggested(false); setSession(null); setWallet(null); setBackupsVerified(false); setBackupPassword(''); setLastExport(null);
    setBalance(null); setReview(null); setRecipient(''); setAmount(emptyDraft); setMaxFee(emptyDraft);
    setPending(null); setReceiptQuery(''); setReceipt(null); setObserverQuery(''); setObserved(null);
    setBusy(false); setBroadcasting(false); setFeedback(null);
  }

  useEffect(() => {
    window.addEventListener('pagehide', reset);
    return () => {
      window.removeEventListener('pagehide', reset);
      invalidate();
    };
  }, []);

  useEffect(() => {
    if (!wallet || backupsVerified) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [wallet, backupsVerified]);

  useEffect(() => {
    if (session) connectedName.current?.focus();
  }, [session]);

  async function run(section: Operation, text: WalletMessage, task: (signal: AbortSignal) => Promise<void>) {
    if (running.current) return;
    running.current = true;
    const signal = lifetime.current.signal;
    setFeedback({ section, text }); setBusy(true);
    try {
      await task(signal);
      if (!signal.aborted) setFeedback(null);
    } catch (error) {
      if (!signal.aborted) setFeedback({ section, error: true, text: error instanceof WalletError ? error.detail : 'failed' });
    } finally {
      if (!signal.aborted) { running.current = false; setBusy(false); setBroadcasting(false); }
    }
  }

  function message(section: Operation) {
    return <div role="status" aria-live="polite" className="w-message">
      {feedback?.section === section && <p className={feedback.error ? 'w-error' : 'w-info'}>{t(feedback.text)}</p>}
    </div>;
  }

  function change(fields: Partial<Network>) {
    if (session || running.current) return;
    setFeedback(null);
    setSuggested(false);
    setNetwork(prev => ({ ...prev, ...fields }));
  }

  function suggestLocal() {
    if (running.current || session || !localPage) return;
    setSuggested(false);
    return run('network', 'setupLocalBusy', async signal => {
      const found = await discoverLocalNetwork(walletFetch(signal), window.location.origin)
        .catch(() => { throw new WalletError('setupLocalFail'); });
      signal.throwIfAborted();
      checkSettings(found);
      setNetwork(found);
      setSuggested(true);
      if (advanced.current) advanced.current.open = true;
    });
  }

  function pin() {
    setSuggested(false);
    return run('network', 'checking', async signal => {
      checkSettings(network);
      const rpc = walletFetch(signal);
      const w = await walletCrypto();
      const options = await w.pinWalletNetwork({
        primary: network.rpc, witness: network.witness, chainIdHex: network.chainIdHex,
        rootHeight: BigInt(network.rootHeight), rootHashHex: network.rootHashHex || undefined, backend: w.backend, fetchImpl: rpc,
      });
      signal.throwIfAborted();
      if (options.genesis.addressHrp !== network.hrp || options.genesis.chainName !== network.name) {
        throw new WalletError('badGenesis');
      }
      const client = new NodeClient(options.primary, rpc);
      const status = await client.status();
      signal.throwIfAborted();
      if (status.chainIdHex !== network.chainIdHex) throw new WalletError('wrongChain');
      setSession({ options, client, guard: new ProofGuard(), writable: allowTestWallet(options.genesis, status) });
      try { localStorage.setItem(storageKey, JSON.stringify(network)); } catch { /* Storage is optional. */ }
    });
  }

  function createWallet() {
    return run('wallet', 'generating', async signal => {
      if (!session?.writable || wallet) return;
      if (!crypto.subtle) throw new WalletError('secure');
      const w = await walletCrypto();
      const keys = await w.generateWalletKeys(w.backend, w.QC_SUITE_1);
      if (signal.aborted) { clearSecrets(keys); return; }
      activeKeys.current = keys;
      setWallet({ keys, accountId: accountIdOf(fromHex(network.chainIdHex), walletPolicy(keys)), policyEpoch: 0 });
    });
  }

  function openBackups(fileA: File, fileB: File, password: string) {
    return run('wallet', 'checkingFiles', async signal => {
      if (!session?.writable) return;
      if (fileA.size > 1024 * 1024 || fileB.size > 1024 * 1024) throw new WalletError('tooBig');
      const [a, b, w] = await Promise.all([fileA.text(), fileB.text(), walletCrypto()]);
      signal.throwIfAborted();
      try {
        const result = await w.openEncryptedBackups({ a, b, password }, w.backend, network, wallet ?? undefined);
        if (signal.aborted || wallet) clearSecrets(result.keys);
        if (signal.aborted) return;
        if (!wallet) {
          activeKeys.current = result.keys;
          setWallet({ keys: result.keys, accountId: result.accountId, policyEpoch: result.policyEpoch });
        }
        setBackupsVerified(true);
        setBackupPassword('');
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (code === 'OTHER_CHAIN') throw new WalletError('otherChain');
        if (code === 'DIFFERENT_WALLET') throw new WalletError('different');
        throw new WalletError('openFailed');
      }
    });
  }

  function exportBackup(part: 'A' | 'B') {
    return run('wallet', { key: 'encrypting', fields: { part } }, async signal => {
      if (!session?.writable || !wallet) return;
      // A balance refresh between downloads must not change the key pair's backup epoch.
      const meta = { accountId: wallet.accountId, chainId: fromHex(network.chainIdHex), networkName: network.name,
        hrp: network.hrp, policyEpoch: wallet.policyEpoch };
      const w = await walletCrypto();
      const make = part === 'A' ? w.backupFileA : w.backupFileB;
      const file = await w.encryptBackup(make(wallet.keys, meta), backupPassword);
      signal.throwIfAborted();
      download(backupFileName(encodeAddress(network.hrp, wallet.accountId), part, wallet.keys), file);
      if (lastExport && lastExport !== part) { setBackupPassword(''); setLastExport(null); }
      else setLastExport(part);
    });
  }

  function publicAccount(address: string) {
    try { return decodeAddress(address.trim(), network.hrp); }
    catch { throw new WalletError({ key: 'badAddress', fields: { prefix: network.hrp } }); }
  }

  function verifyBalance(mine: boolean) {
    return run(mine ? 'wallet' : 'observer', 'checkingAccount', async signal => {
      if (!session) return;
      if (mine) { setReview(null); setBalance(null); }
      else setObserved(null);
      const accountId = mine && wallet ? wallet.accountId : publicAccount(observerQuery);
      const w = await walletCrypto();
      const proof = await session.guard.check('account', () => w.verifyWalletAccount({ ...session.options, accountId }),
        'noBalance');
      signal.throwIfAborted();
      if (mine) setBalance(proof);
      else setObserved(proof);
    });
  }

  function verifyReceipt() {
    return run('receipt', 'checkingReceipt', async signal => {
      if (!session) return;
      setReceipt(null);
      const txHashHex = receiptQuery.trim();
      if (!/^[a-f0-9]{96}$/.test(txHashHex)) throw new WalletError('badId');
      const w = await walletCrypto();
      const result = await session.guard.check('receipt', () => w.verifyWalletReceipt({
        ...session.options, txHashHex, waitForPending: () => pause(signal, 2000),
      }),
        'noProof');
      signal.throwIfAborted();
      setReceipt(result);
      if (pending?.id === txHashHex) { setPending(null); setBalance(null); }
    });
  }

  async function checkSender(selected: Session, active: ActiveWallet, signal: AbortSignal) {
    signal.throwIfAborted();
    const w = await walletCrypto();
    const [proof, status] = await Promise.all([
      selected.guard.check('account', () => w.verifyWalletAccount({ ...selected.options, accountId: active.accountId }),
        'noSender'),
      selected.client.status(),
    ]);
    signal.throwIfAborted();
    if (status.chainIdHex !== network.chainIdHex || !allowTestWallet(selected.options.genesis, status)) {
      throw new WalletError('changed');
    }
    if (!matchesPolicy(proof.account, network.chainIdHex, active.accountId, active.keys)) {
      throw new WalletError('policyMismatch');
    }
    return proof;
  }

  function reviewPayment() {
    return run('send', 'checkingTransfer', async signal => {
      if (!session?.writable || !wallet || !backupsVerified || pending) return;
      setReview(null);
      const recipientId = publicAccount(recipient);
      let value: bigint, cap: bigint | null;
      try {
        value = parseDraft(amount);
        cap = maxFee.raw.trim() ? parseDraft(maxFee) : null;
      } catch { throw new WalletError('badAmount'); }
      if (value === 0n) throw new WalletError('zero');
      const proof = await checkSender(session, wallet, signal);
      const { account, height } = proof;
      setBalance(proof);
      const params = paramsFromJson(session.options.genesis.params);
      const transfer = {
        chainId: fromHex(network.chainIdHex), accountId: wallet.accountId, policy: walletPolicy(wallet.keys),
        epoch: account.policyEpoch, sequence: account.sequence,
        expiryHeight: paymentExpiry(height, params.expiryMaxAhead), maxFee: cap ?? 0n,
        body: { type: 'TRANSFER' as const, recipient: recipientId, amount: value },
      };
      const w = await walletCrypto();
      const bounds = w.transferFeeBounds(params, transfer, account.policy === null);
      const fee = cap ?? bounds.newRecipient;
      if (fee < bounds.existing) throw new WalletError({ key: 'lowFee', fields: { fee: formatAmount(bounds.existing) } });
      if (fee < bounds.newRecipient) {
        await session.guard.check('account', () => w.verifyWalletAccount({ ...session.options, accountId: recipientId }),
          { key: 'newFee', fields: { fee: formatAmount(bounds.newRecipient) } });
        signal.throwIfAborted();
      }
      if (value + fee > account.balance) throw new WalletError('insufficient');
      const { m } = w.buildTx({ ...transfer, maxFee: fee });
      const decoded = w.reviewTransfer({ m, recipient: recipient.trim(), amount: value, maxFee: fee, network });
      setReview({ decoded, proof });
    });
  }

  function confirmAndSend() {
    return run('send', 'signing', async signal => {
      if (!session?.writable || !wallet || !review || !backupsVerified || pending) return;
      const { decoded, proof } = review;
      if (!navigator.locks) throw new WalletError('noLock');
      const w = await walletCrypto();
      signal.throwIfAborted();
      const checked = w.reviewTransfer({ m: decoded.m, recipient: decoded.recipient, amount: decoded.amount, maxFee: decoded.maxFee, network });
      if (decoded.digest !== checked.digest || decoded.txIdHex !== checked.txIdHex || decoded.expiryHeight !== checked.expiryHeight ||
          checked.sequence !== proof.account.sequence) {
        throw new WalletError('mutated');
      }
      let latest = proof.height;
      try {
        await w.confirmAndBroadcast({
          review: checked, confirmed: true, accountIdHex: hex(wallet.accountId),
          lock: { request: (name, callback) => navigator.locks.request(name, { signal }, callback) },
          recheck: async () => {
            const next = await checkSender(session, wallet, signal);
            if (next.account.sequence !== proof.account.sequence || next.account.policyEpoch !== proof.account.policyEpoch ||
              next.height < latest || nextPaymentHeight(next.height) > checked.expiryHeight ||
              next.account.balance < checked.amount + checked.maxFee ||
              (next.account.policy === null) !== (proof.account.policy === null)) {
              throw new WalletError('expired');
            }
            latest = next.height;
          },
          sign: async m => {
            const reveal = proof.account.policy === null ? walletPolicy(wallet.keys) : null;
            return (await signInWorker(wallet.keys, m, reveal, signal)).tx;
          },
          broadcast: async tx => {
            signal.throwIfAborted();
            const id = checked.txIdHex;
            setBroadcasting(true);
            setFeedback({ section: 'send', text: 'submitting' });
            setPending({ id, accepted: false });
            setReceipt(null); setReceiptQuery(id); setBalance(null); setReview(null);
            try { w.requireMatchingTxId(id, await session.client.submit(tx)); }
            catch { throw new WalletError('wrongId'); }
            signal.throwIfAborted();
            setPending({ id, accepted: true });
            setRecipient(''); setAmount(emptyDraft); setMaxFee(emptyDraft);
          },
        });
      } finally {
        if (!signal.aborted) setReview(null);
      }
    });
  }

  const { hrp } = network;
  const unit = hrp === 'qc' ? 'QC' : 'tQC';
  const address = wallet ? encodeAddress(hrp, wallet.accountId) : '';
  const decoded = review?.decoded;
  const renderBalance = (proof: AccountProof) => <div className="w-proof" role="status">
    <strong dir="ltr">{t.amount(proof.account.balance)} {unit}</strong>
    <span>{t('verifiedHeight', { height: String(proof.height) })}</span>
  </div>;

  return <main id="main" className="wallet-workspace">
    <div className="w-intro">
      <div>
        <span className="w-kicker"><i /> {t('tools')}</span>
        <h1>{t('title')}</h1>
        <p>{t('intro')}</p>
      </div>
      {session && <button className="w-secondary" disabled={broadcasting} onClick={() => {
        if (!wallet || backupsVerified || window.confirm(t('discard'))) reset();
      }}>{wallet ? t('lock') : t('change')}</button>}
    </div>
    {!session && <WalletIntro t={t} />}
    {!session ? <section id="wallet-network" className="w-network" aria-labelledby="network-options" tabIndex={-1}>
      <div className="w-network-head">
        <div>
          <h2 id="network-options">{t('connect')}</h2>
          <p>{t(localPage ? 'setupLocalHelp' : 'setupWait')}</p>
        </div>
        {localPage && <button id="local-fill" disabled={busy} onClick={() => void suggestLocal()}>{t('setupLocal')}</button>}
      </div>
      {feedback?.section === 'network' && typeof feedback.text === 'string' && ['setupLocalBusy','setupLocalFail'].includes(feedback.text) && message('network')}
      {suggested && <p role="status" className="w-success">{t('setupLocalDone')}</p>}
      <details ref={advanced} className="w-advanced">
        <summary>{t('setupManual')}</summary>
        <p>{t('setupManualHelp')} <a className="w-setup" href="/#setup">{t('setup')}</a></p>
        <div className="w-layout">
      <section className="w-card" aria-labelledby="connect-title">
        <h2 id="connect-title">{t('connect')}</h2>
        <p>{t('connectHelp')}</p>
        <form className="w-stack" spellCheck={false} autoComplete="off" onSubmit={e => { e.preventDefault(); void pin(); }}>
          <fieldset className="w-stack" disabled={busy}>
            <div className="w-row">
              <label>{t('rpc')}<input type="url" value={network.rpc} onChange={e => change({ rpc: e.target.value.trim() })} placeholder="https://node.example" required /></label>
              <label>{t('witness')}<input type="url" value={network.witness} onChange={e => change({ witness: e.target.value.trim() })} placeholder="https://witness.example" required /></label>
            </div>
            <div className="w-row">
              <GuidedInput id="wallet-name" label={t('name')} hint={t('nameHint')} dir="auto"
                value={network.name} onChange={e => change({ name: e.target.value })} required />
              <label>{t('prefix')}<select value={hrp} onChange={e => change({ hrp: e.target.value === 'qc' ? 'qc' : 'tqc' })}>
                <option value="tqc">tqc · {t('test')}</option>
                <option value="qc">qc · {t('readOnly')}</option>
              </select></label>
            </div>
            <GuidedInput id="wallet-chain" label={t('chain')} hint={t('hex96')}
              value={network.chainIdHex} onChange={e => change({ chainIdHex: e.target.value.trim() })} required />
            <div className="w-row">
              <label>{t('root')}<input inputMode="numeric" value={network.rootHeight} onChange={e => change({ rootHeight: e.target.value.trim() })} placeholder={t('height')} required /></label>
              <GuidedInput id="wallet-root-hash" label={t('hash') + ' ' + (hrp === 'qc' ? t('required') : t('optional'))}
                hint={t('hex64')} value={network.rootHashHex} onChange={e => change({ rootHashHex: e.target.value.trim() })} required={hrp === 'qc'} />
            </div>
          </fieldset>
          <small>{t('remember')}</small>
          {!(typeof feedback?.text === 'string' && ['setupLocalBusy','setupLocalFail'].includes(feedback.text)) && message('network')}
          {busy ? <button type="button" className="w-secondary" onClick={reset}>{t('stopCheck')}</button> :
            <button type="submit">{t('pin')}</button>}
        </form>
      </section>
      <SetupGuide t={t} />
        </div>
      </details>
    </section> : <>
      <section className="w-card w-pinned">
        <div>
          <span className="w-kicker"><i /> {session.writable ? t('test') : t('readOnly')}</span>
          <h2 dir="auto" ref={connectedName} tabIndex={-1}>{network.name}</h2>
          <p>{t('pinned', { height: String(session.options.root.height) })}</p>
        </div>
        <details>
          <summary>{t('inspect')}</summary>
          <dl>
            <dt>{t('primary')}</dt><dd dir="ltr">{session.options.primary}</dd>
            <dt>{t('witnessRpc')}</dt><dd dir="ltr">{session.options.witness}</dd>
            <dt>{t('chainId')}</dt><dd><code>{network.chainIdHex}</code></dd>
            <dt>{t('checkpoint')}</dt><dd><code>{hex(session.options.root.headerHash)}</code></dd>
          </dl>
        </details>
        {session.guard.halted && <p className="w-error" role="alert">{t('conflict')}</p>}
        {!session.writable && <p>{t('readOnlyHelp')}</p>}
      </section>
      {session.writable && <div className="w-cols">
        <section className="w-card">
          <h2>{t('wallet')}</h2>
          {!wallet ? <>
            <p>{t('memory')}</p>
            <button disabled={busy} onClick={() => void createWallet()}>{t('create')}</button>
            <h3 className="w-divider">{t('restoreTitle')}</h3>
            <BackupFiles t={t} verifying={false} disabled={busy} onOpen={openBackups} />
          </> : <>
            {backupsVerified ? <>
              <p className="w-success">{t('verified')}</p>
              <div><h3>{t('address')}</h3><code>{address}</code></div>
              {!balance && !pending && <p>{t('funding')}</p>}
              {balance && renderBalance(balance)}
              {balance && !matchesPolicy(balance.account, network.chainIdHex, wallet.accountId, wallet.keys) &&
                <p className="w-error">{t('policyMismatch')}</p>}
              <button className="w-secondary" disabled={busy || !!review || session.guard.halted} onClick={() => void verifyBalance(true)}>{t('balanceCheck')}</button>
            </> : <p className="w-info">{t('saveNow')}</p>}
            <details open={!backupsVerified}>
              <summary>{backupsVerified ? t('exportAgain') : t('protect')}</summary>
              <div className="w-stack">
                <label>{t('protectPassword')}
                  <input dir="auto" type="password" autoComplete="new-password" value={backupPassword} disabled={busy}
                    onChange={e => { setBackupPassword(e.target.value); setLastExport(null); }}
                    placeholder={t('passwordLength')} />
                </label>
                <small>{t('passwordHelp')}</small>
                {(['A', 'B'] as const).map(part => <button key={part} className="w-secondary"
                  disabled={busy || !backupPasswordLongEnough(backupPassword)} onClick={() => void exportBackup(part)}>
                  {t('download', { part })} {lastExport === part && <span aria-hidden="true">✓</span>}
                </button>)}
              </div>
            </details>
          </>}
          {(!wallet || backupsVerified || !feedback?.error) && message('wallet')}
        </section>
        {wallet && !backupsVerified ? <section className="w-card">
          <h2>{t('recovery')}</h2>
          <BackupFiles t={t} verifying disabled={busy} onOpen={openBackups} />
          {feedback?.error && message('wallet')}
          <small>{t('next')}</small>
        </section> : wallet ? <section className="w-card">
          <h2>{t('send')}</h2>
          {pending ? <>
            <p className="w-info">{broadcasting ? t('awaiting') : pending.accepted ?
              t('accepted') :
              t('uncertain')}</p>
            <div><h3>{t('localId')}</h3><code>{pending.id}</code></div>
            <button className="w-secondary" disabled={busy} onClick={() => {
              setReceipt(null); setReceiptQuery(pending.id);
              document.getElementById('receipt-id')?.focus();
            }}>{t('useId')}</button>
          </> : decoded ? <>
            <h3>{t('confirm')}</h3>
            <dl>
              <dt>{t('network')}</dt><dd dir="auto">{decoded.network}</dd>
              <dt>{t('action')}</dt><dd>{t('transfer')}</dd>
              <dt>{t('recipient')}</dt><dd><code>{decoded.recipient}</code></dd>
              <dt>{t('amount')}</dt><dd><bdi dir="ltr">{t.amount(decoded.amount)} tQC</bdi> <small>{t('units', { amount: String(decoded.amount) })}</small></dd>
              <dt>{t('fee')}</dt><dd><bdi dir="ltr">{t.amount(decoded.maxFee)} tQC</bdi> <small>{t('units', { amount: String(decoded.maxFee) })}</small></dd>
              <dt>{t('total')}</dt><dd><strong dir="ltr">{t.amount(decoded.amount + decoded.maxFee)} tQC</strong></dd>
              <dt>{t('expiry')}</dt><dd>{String(decoded.expiryHeight)}</dd>
              <dt>{t('digest')}</dt><dd><code>{decoded.digest}</code></dd>
            </dl>
            <p>{t('confirmText')}</p>
            <div className="w-row">
              <button disabled={busy || session.guard.halted} onClick={() => void confirmAndSend()}>{t('sign')}</button>
              <button className="w-secondary" disabled={busy} onClick={() => { setReview(null); setFeedback(null); }}>{t('cancel')}</button>
            </div>
          </> : <form className="w-stack" onSubmit={e => { e.preventDefault(); void reviewPayment(); }}>
            <label>{t('recipientAddress')}<input value={recipient} disabled={busy} onChange={e => setRecipient(e.target.value)} placeholder="tqc1…" required spellCheck={false} /></label>
            <div className="w-row">
              <label>{t('amount')}<input inputMode="decimal" maxLength={48} value={amount.raw} disabled={busy} onChange={e => setAmount(updateDraft(amount, e.target.value, t))} placeholder={'0' + t.decimal + '00'} required /></label>
              <label>{t('fee')}<input inputMode="decimal" maxLength={48} value={maxFee.raw} disabled={busy} onChange={e => setMaxFee(updateDraft(maxFee, e.target.value, t))} placeholder={t('auto')} /></label>
            </div>
            <small>{t('feeHelp')}</small>
            <button type="submit" disabled={busy || session.guard.halted}>{t('review')}</button>
          </form>}
          {message('send')}
        </section> : <aside className="w-guide">
          <span className="w-kicker"><i /> {t('local')}</span>
          <h2>{t('twoKeys')}</h2>
          <p>{t('twoKeysText')}</p>
          <ol>
            <li><b>{t('saveBoth')}</b><p>{t('uniquePassword')}</p></li>
            <li><b>{t('recovery')}</b><p>{t('reopen')}</p></li>
            <li><b>{t('reviewBefore')}</b><p>{t('compare')}</p></li>
          </ol>
        </aside>}
      </div>}
      <div className="w-section">
        <h2>{t('public')}</h2>
        <p>{t('publicHelp')}</p>
      </div>
      <div className="w-cols">
        <section className="w-card">
          <h3>{t('checkBalance')}</h3>
          <p>{t('balanceHelp')}</p>
          <form className="w-stack" onSubmit={e => { e.preventDefault(); void verifyBalance(false); }}>
            <label>{t('publicAddress')}<input value={observerQuery} disabled={busy} required spellCheck={false} placeholder={hrp + '1…'}
              onChange={e => { setObserverQuery(e.target.value); setObserved(null); if (feedback?.section === 'observer') setFeedback(null); }} /></label>
            <button className="w-secondary" disabled={busy || session.guard.halted}>{t('publicBalance')}</button>
          </form>
          {observed && renderBalance(observed)}
          {message('observer')}
        </section>
        <section className="w-card">
          <h3>{t('verifyTitle')}</h3>
          <p>{t('verifyHelp')}</p>
          <form className="w-stack" onSubmit={e => { e.preventDefault(); void verifyReceipt(); }}>
            <GuidedInput id="receipt-id" label={t('txId')} hint={t('hex96')} value={receiptQuery} disabled={busy} required spellCheck={false}
              onChange={e => { setReceiptQuery(e.target.value); setReceipt(null); if (feedback?.section === 'receipt') setFeedback(null); }} />
            <button className="w-secondary" disabled={busy || session.guard.halted}>{receipt ? t('again') : t('verify')}</button>
          </form>
          {receipt && <div className="w-proof" role="status">
            <strong>{t('finality')}</strong><span>{t('executed', { height: String(receipt.height) })}</span>
            <span>{t('blockHash')}</span><code>{receipt.blockHashHex}</code>
          </div>}
          {message('receipt')}
        </section>
      </div>
    </>}
  </main>;
}
