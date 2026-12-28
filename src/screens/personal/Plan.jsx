import { priceOrder, DISCOUNTS, pctText, aed } from '../../domain/discounts.js';
import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Screen, TopBar, Option, Footer, Icon, MorningPills, Qty, Ring, RuledDate, Go, InfoTip, SunArc, Tick, UnavailableNote
} from '../../components/ui.jsx';
import { PREF_ICON, PREF_SHORT, PREF_TITLE } from './Profile.jsx';
import { useConfig, closedOn } from '../../state/config.js';
import { useStore } from '../../state/store.jsx';
import { track } from '../../api.js';
import {
  CONTEXTS, PREFERENCES, dateInfo, planningWeeks, recommendDay, hydrate, dayPrice, sizePrice, todayIso,
  canChooseSize, boxName, componentName, componentIcon, componentPortion, contextLabel, eatingLabel, prefLabel,
  dietLabel, allergyLabel, sizeLabel, addonPrice, tomorrowIso as dubaiTomorrowIso, unsafeComponents, stillOffered, needsPreference, typeAvailable, TYPE_UNAVAILABLE, orderingUnavailable, dubaiNote, boxPhoto, containsAllergens
} from '../../domain/app.js';
import { usePruneExpired } from '../../state/orders.jsx';
import { BoxEditor, FlavourPicker, LoafPicker, offeredPastries } from '../../components/BoxEditor.jsx';
import { addonGroups, applyUserSwaps } from '../../domain/engine.js';
import { PRICING, cutoffFor, glutenFreeBlocked, GLUTEN_FREE_MESSAGE, NO_BREAKFASTS_MESSAGE } from '../../domain/standards.js';

const CONTEXT_ICON = { active: 'bolt', regular: 'brief', busy: 'clock', relaxed: 'coffee' };
/* MB-PER-001 §2 — the purpose of each Daily Context, word for word. */
const CONTEXT_TEXT = Object.fromEntries(CONTEXTS.map(c => [c.id, c.blurb]));

/* ---------- helpers ---------- */
function usePlan() {
  const { state, set } = useStore();
  const plan = state.plan;
  const infos = plan.dates.map(dateInfo);
  return { state, set, plan, infos };
}

function afterSave(plan, iso) {
  const i = plan.dates.indexOf(iso);
  const next = plan.dates.slice(i + 1).find(d => !plan.days[d]?.saved) || plan.dates.find(d => !plan.days[d]?.saved);
  if (!next) return '/plan/summary';
  const prev = plan.dates[plan.dates.indexOf(next) - 1];
  return prev && plan.days[prev]?.saved ? `/plan/day/${next}/next` : `/plan/day/${next}/context`;
}

const dayComma = iso => { const d = dateInfo(iso); return `${d.wd}, ${d.day} ${d.mon}`; };
const extrasLine = addons => addons.map(a => `${a.qty} ${componentName(a.item)}${a.unit ? ` (${a.unit} loaf)` : ''}${a.qty > 1 && !a.unit ? 's' : ''}${a.flavour ? ` (${a.flavour})` : ''}`).join(', ');
/** Copy a past morning onto a new date, re-checked against the current Morning Profile
    (PER §3.2: copies stay editable; safety rules always re-apply). */
export function copyDay(cfg, profile) {
  const preference = (profile.preferences || []).includes(cfg.preference) ? cfg.preference : null;
  const day = copyDayCfg(cfg, profile, preference);
  return preference ? { ...day, preference } : day;
}
function copyDayCfg(cfg, profile, preference) {
  const options = recommendDay(profile, cfg.context, preference);
  if (options.none) return { context: cfg.context, which: 'primary', options, cfg: null, saved: false, copied: true, changed: true };
  const still = [options.primary, options.alternative].find(o => o && o.recipeId === cfg.recipeId);
  if (still) {
    const c = structuredClone(cfg);
    if (!preference) delete c.preference;   // a type no longer in the profile is not carried over
    /* Swaps carry over when they are still valid for this morning. */
    const sameParts = applyUserSwaps(hydrate(structuredClone(still), profile), c.components).ok;
    return { context: cfg.context, which: still.which, options, cfg: sameParts ? c : { ...still, size: c.size, addons: c.addons }, saved: true, copied: true };
  }
  return { context: cfg.context, which: 'primary', options, cfg: { ...options.primary, size: cfg.size, addons: cfg.addons }, saved: false, copied: true, changed: true };
}

/** What a recommendation depends on in the profile: a change means it must be re-run. */
const profileKey = p => JSON.stringify([p.eatingStyle, [...p.preferences].sort(), [...p.dietary].sort(), [...p.allergies].sort()]);


/* ---------- Start: skip onboarding for returning users ---------- */
export function Start() {
  const { state } = useStore();
  /* A first plan that is still unpaid restarts at step 1 (answers kept), so the 5-step flow never opens on step 4. */
  /* A profile with nothing to order goes to Choose dates too, which explains it and offers the profile. */
  return <Navigate to={state.profileDone && (!state.onboarding || orderingUnavailable(state.profile)) ? '/plan/dates' : '/profile/eating'} replace />;
}

/* ---------- Choose dates (style-1 P07) ---------- */
export function ChooseDates() {
  const { state, set, plan } = usePlan();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const reuse = params.get('reuse');       // orderId — Use This Plan Again
  const reorder = params.get('reorder');   // orderId:date — Reorder a Previous Morning
  const weeks = useMemo(() => planningWeeks(), []);
  const [week, setWeek] = useState(0);
  const config = useConfig();
  const [picked, setPicked] = useState(() => plan.dates.filter(d => weeks.flat().some(w => w.iso === d)));

  const toggle = iso => setPicked(p => p.includes(iso) ? p.filter(x => x !== iso) : [...p, iso].sort());
  const sourceOrder = reuse ? state.orders.find(o => o.id === reuse) : null;
  const source = sourceOrder ? { ...sourceOrder, days: sourceOrder.days.filter(d => !d.cancelled) } : null;
  const [roId, roDate] = (reorder || '').split(':');
  const roDay = reorder ? state.orders.find(o => o.id === roId)?.days.find(d => d.date === roDate) : null;

  const proceed = () => {
    if (!reuse && !reorder) track('plan_started');
    if (picked.some(iso => closedOn(config, iso))) { setPicked(p => p.filter(iso => !closedOn(config, iso))); return; }
    set(s => {
      const days = {};
      picked.forEach((iso, i) => {
        /* Copy the same weekday when the source has one (Monday → Monday), else in order. */
        const wd = dateInfo(iso).wd;
        const copyFrom = source?.days.length
          ? source.days.find(d => dateInfo(d.date).wd === wd) || source.days[i % source.days.length]
          : roDay;
        if (copyFrom) days[iso] = copyDay(copyFrom.cfg, s.profile);
        else if (s.plan.days[iso]) days[iso] = s.plan.days[iso];
      });
      s.plan = { dates: picked, days };
    });
    nav(source || roDay ? '/plan/summary' : `/plan/day/${picked.find(d => !plan.days[d]?.saved) || picked[0]}/context`);
  };

  if (!state.profileDone) return <Navigate to="/profile/eating" replace />;
  /* Client feedback 25 Dec 2026: nothing can be ordered with this profile, so say so here instead of opening the flow. */
  const stuck = orderingUnavailable(state.profile);
  if (stuck) {
    const home = state.session ? '/today' : '/';
    return (
      <Screen>
        <TopBar back={home} close={null}><span className="topbar-title">Plan your mornings</span></TopBar>
        <main className="screen-main" style={{ paddingTop: 16, gap: 24 }}><UnavailableNote message={stuck} /></main>
        <Footer>
          <Link to="/profile/dietary?edit=plan" className="btn">Review my profile</Link>
          {stuck === NO_BREAKFASTS_MESSAGE && <Link to="/profile/preferences?edit=plan" className="btn-text" style={{ alignSelf: 'center' }}>Change my breakfast types</Link>}
          <Link to={home} className="btn-text" style={{ alignSelf: 'center' }}>Back to Home</Link>
        </Footer>
      </Screen>
    );
  }
  const first = weeks[0][0];
  const today = dateInfo(todayIso());
  const tomorrowIso = dubaiTomorrowIso();
  /* After 9:00 PM tomorrow is closed: show it as Closed rather than leaving it out. */
  const closed = first.iso !== tomorrowIso ? [{ ...dateInfo(tomorrowIso), disabled: true, closedLabel: 'Closed' }] : [];
  /* Public holidays and closures from operations can't be picked. */
  const tiles = (week === 0 ? [{ ...today, disabled: true, closedLabel: 'Today' }, ...closed, ...weeks[0]] : weeks[week])
    .map(d => (!d.disabled && closedOn(config, d.iso) ? { ...d, disabled: true, closedLabel: 'Closed', reason: closedOn(config, d.iso) } : d));
  const closures = tiles.filter(d => d.reason);
  const weekLabel = week === 0 ? 'This week' : week === 1 ? 'Next week' : `${weeks[week][0].day}–${weeks[week][6].day} ${weeks[week][6].mon}`;
  const monthName = dateInfo(tiles[1]?.iso || tiles[0].iso).date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const hoursLeft = Math.max(0, (cutoffFor(first.iso) - new Date()) / 3.6e6);
  const isTomorrow = first.iso === tomorrowIso;
  /* DSN §6: a first-time customer sees one continuous 5-step progress (profile 1–3, dates 4, daily context 5). */
  const firstRun = state.onboarding && !source && !roDay;

  return (
    <Screen>
      {/* A fixed previous screen: browser history could lead back into a morning already open and loop. */}
      <TopBar back={firstRun && !source && !roDay ? '/profile/dietary' : state.session ? '/today' : '/'} close={null}><span className="topbar-title">{source ? 'Use this plan again' : roDay ? 'Reorder a morning' : firstRun ? 'Step 4 of 5' : 'Plan your mornings'}</span></TopBar>
      {firstRun && <div style={{ paddingTop: 8 }}><SunArc step={4} total={5} /></div>}
      <main className="screen-main" style={{ paddingTop: firstRun ? 24 : 16, gap: 24 }}>
        <div className="stack gap-8">
          <span className="eyebrow">{source || roDay ? 'Choose new dates' : 'Choose your mornings'}</span>
          <h1 className="h-display">{source ? 'Which dates should we copy your plan to?' : roDay ? 'Which mornings would you like it again?' : 'Which mornings should we plan?'}</h1>
          {/* A profile saved with Gluten-Free while it isn't available (client feedback PRD-004). */}
          {glutenFreeBlocked(state.profile.dietary) && (
            <div className="banner-warn" role="alert"><Icon name="alert" size={18} stroke={2} color="var(--warn)" style={{ flex: 'none' }} />
              <span>{GLUTEN_FREE_MESSAGE} <Link to="/profile/dietary?edit=me" className="link" style={{ color: 'inherit' }}>Update my dietary needs</Link></span></div>
          )}
        </div>

        {/* On the narrowest phones the week controls wrap under the month instead of widening the page
            (a wider page made the browser zoom out and pushed the Continue button off screen). */}
        <div className="row" style={{ flexWrap: 'wrap', rowGap: 2 }}>
          <span className="strong" style={{ fontSize: 18, whiteSpace: 'nowrap' }}>{monthName}</span>
          <span className="row" style={{ gap: 0, marginLeft: 'auto' }} role="group" aria-label="Week">
            <button type="button" className="icon-btn" style={{ border: 0, background: 'none', width: 36, height: 40 }} aria-label="Previous week" disabled={week === 0} onClick={() => setWeek(w => w - 1)}><Icon name="back" size={18} stroke={1.8} /></button>
            <span style={{ fontSize: 15.5, whiteSpace: 'nowrap', minWidth: 80, textAlign: 'center' }} aria-live="polite">{weekLabel}</span>
            <button type="button" className="icon-btn" style={{ border: 0, background: 'none', width: 36, height: 40 }} aria-label="Next week" disabled={week === weeks.length - 1} onClick={() => setWeek(w => w + 1)}><Icon name="chevron" size={18} stroke={1.8} /></button>
          </span>
        </div>

        <div className="grid-4">
          {tiles.map(d => {
            const on = picked.includes(d.iso);
            return (
              <button key={d.iso} type="button" className={`day${on ? ' on' : ''}`} aria-pressed={on} disabled={d.disabled}
                aria-label={`${d.long}${d.disabled ? ', closed' : on ? ', selected' : ''}`} onClick={() => toggle(d.iso)}>
                {on && <span className="ck"><Icon name="check" size={13} stroke={2.6} /></span>}
                <span className="wd">{d.wd}</span><span className="dn">{d.day}</span>
                <span className="mo">{d.disabled ? d.closedLabel : d.mon}</span>
                {d.iso === tomorrowIso && !on && <span className="sr-only">, tomorrow</span>}
              </button>
            );
          })}
        </div>

        {picked.length > 0 && (
          <div className="row" style={{ justifyContent: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
            <span className="date-pill" style={{ background: 'var(--espresso)', color: 'var(--ivory)', borderColor: 'var(--espresso)' }}>{picked.length} morning{picked.length > 1 ? 's' : ''}</span>
          </div>
        )}
        {source && (() => {
          /* PER §3.2: copy the same weekdays to next week — preselected, the customer still reviews and confirms. */
          const wds = new Set(source.days.map(d => dateInfo(d.date).wd));
          const next = (weeks[1] || []).filter(d => wds.has(d.wd) && !closedOn(config, d.iso)).map(d => d.iso);
          return next.length > 0 && (
            <button type="button" className="btn-text" style={{ alignSelf: 'flex-start' }} onClick={() => { setWeek(1); setPicked(next); }}>
              <Icon name="repeat" size={16} />Same weekdays next week ({[...wds].join(', ')})
            </button>
          );
        })()}
        {closures.length > 0 && <span className="xs">{closures.map(d => `Closed ${d.wd} ${d.day} ${d.mon}, ${d.reason}`).join('; ')}</span>}

        {week === 0 && hoursLeft > 0 && (
          <div className="panel" style={{ flexDirection: 'row', alignItems: 'center', gap: 16, padding: '16px 20px' }}>
            <Ring fraction={Math.min(1, hoursLeft / 24)} label={`${Math.floor(hoursLeft)}h`} size={42} />
            <span className="stack" style={{ lineHeight: 1.35 }}>
              <span className="strong" style={{ fontSize: 16 }}>{isTomorrow ? `Tomorrow (${dayComma(first.iso)})` : dayComma(first.iso)} closes at 9:00 PM{isTomorrow ? '' : ` the evening before`}{dubaiNote()}</span>
              <span className="help" style={{ fontSize: 15 }}>Same-day orders aren’t available. We bake for the morning ahead.</span>
            </span>
          </div>
        )}

      </main>
      <Footer>
        <button className="btn" disabled={!picked.length || glutenFreeBlocked(state.profile.dietary)} onClick={proceed}>
          {!picked.length ? 'Choose at least one morning'
            : source || roDay ? <Go>Copy to these dates</Go>
              : <Go>{picked.length > 1 ? `Plan ${dayComma(picked.find(d => !plan.days[d]?.saved) || picked[0])} first` : `Plan ${dayComma(picked[0])}`}</Go>}
        </button>
      </Footer>
    </Screen>
  );
}

/* ---------- Daily context (style-1 P08) ---------- */
export function DailyContext() {
  const { iso } = useParams();
  const { state, set, plan, infos } = usePlan();
  const nav = useNavigate();
  /* MB-PER-001 §4 learned behaviour: suggest the morning type this customer chose last time for this weekday.
     Nothing is assumed for a new customer — they choose (FLW §4). The recommendation itself stays deterministic. */
  const learned = () => {
    const wd = dateInfo(iso).wd;
    const past = state.orders.flatMap(o => o.days).filter(d => !d.cancelled && dateInfo(d.date).wd === wd).sort((a, b) => b.date.localeCompare(a.date))[0];
    return past?.cfg?.context || null;
  };
  const [ctx, setCtx] = useState(() => plan.days[iso]?.context || learned());
  /* Client feedback REC-021 / FLW-011: with several breakfast types in the profile, the customer picks one
     for this morning (only their own types, nothing preselected for a new morning). One type: not asked. */
  const types = state.profile.preferences || [];
  const askType = types.length > 1;
  const [pref, setPref] = useState(() => (types.includes(plan.days[iso]?.preference) ? plan.days[iso].preference : null));
  /* Client feedback (Dairy-Free): a breakfast type with no safe breakfast for this customer and morning is greyed
     out, never offered and then ending in "no match". Checked with the same engine as the recommendation. */
  const [why, setWhy] = useState(null);
  const open = Object.fromEntries(types.map(t => [t, typeAvailable(state.profile, t, ctx)]));
  const anyOpen = types.some(t => open[t]);
  const ctxOpen = !ctx || (askType ? anyOpen : !recommendDay(state.profile, ctx).none);
  useEffect(() => { if (pref && !open[pref]) setPref(null); }, [ctx]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!plan.dates.includes(iso) || orderingUnavailable(state.profile)) return <Navigate to="/plan/dates" replace />;
  const i = plan.dates.indexOf(iso);
  const firstRun = !!state.onboarding;
  /* Back goes to the step before this one, never through browser history (which may be empty after a reload). */
  const prevIso = plan.dates[i - 1];
  const back = !prevIso ? '/plan/dates' : plan.days[prevIso]?.saved ? `/plan/day/${iso}/next` : `/plan/day/${prevIso}/context`;

  const go = () => {
    /* Coming back with the same morning type keeps the breakfast as it was customised. */
    const day = plan.days[iso];
    const dayPref = askType ? pref : null;
    if (day?.cfg && day.context === ctx && (day.preference || null) === dayPref && day.profileKey === profileKey(state.profile)) return nav(`/plan/day/${iso}/box`);
    /* Same inputs → same recommendation (MB-REC-001 §1.4); feedback never reorders it (§14). */
    const options = recommendDay(state.profile, ctx, dayPref);
    /* REC §15: a no-match is recorded with its inputs and reason code. */
    track(options.none ? 'no_match' : 'recommendation_shown', options.none ? { reasonCode: 'NO_ELIGIBLE_RECOMMENDATION', context: ctx, eatingStyle: state.profile.eatingStyle, preferences: dayPref ? [dayPref] : state.profile.preferences, dietary: state.profile.dietary, allergies: state.profile.allergies } : { recipeId: options.primary.recipeId });
    /* Start from the size the customer chose last time (they can change it on the next screen). */
    const lastSize = state.orders.flatMap(o => o.days).filter(d => !d.cancelled && d.cfg?.size && d.cfg.size !== 'standard').sort((a, b) => b.date.localeCompare(a.date))[0]?.cfg.size;
    const first = options.none ? null : { ...options.primary, size: canChooseSize(options.primary) && lastSize ? lastSize : options.primary.size };
    set(s => { s.plan.days[iso] = { context: ctx, ...(dayPref ? { preference: dayPref } : {}), which: 'primary', options, cfg: first, saved: false, profileKey: profileKey(s.profile) }; });
    nav(`/plan/day/${iso}/box`);
  };

  return (
    <Screen>
      <TopBar back={back} close={null}><span className="topbar-title">{firstRun ? 'Step 5 of 5' : `Morning ${i + 1} of ${plan.dates.length}`}</span></TopBar>
      {firstRun && <div style={{ paddingTop: 8 }}><SunArc step={5} total={5} /></div>}
      <main className="screen-main" style={{ paddingTop: firstRun ? 24 : 8, gap: 24 }}>
        {firstRun && <span className="eyebrow">Your daily context{plan.dates.length > 1 ? <span style={{ color: 'var(--text-3)' }}>, morning {i + 1} of {plan.dates.length}</span> : null}</span>}
        {infos.length > 1 && <MorningPills dates={infos} active={iso} done={plan.dates.filter(x => plan.days[x]?.saved)} />}
        <RuledDate eyebrow="Planning">{dateInfo(iso).long}</RuledDate>
        <div className="stack gap-8">
          <h1 className="q">What kind of morning will it be?</h1>
          <p className="help" style={{ fontSize: 17 }}>We’ll match the breakfast to this day only.</p>
        </div>
        <div className="stack gap-16" role="radiogroup" aria-label="Daily context">
          {CONTEXTS.map(c => (
            <Option key={c.id} icon={CONTEXT_ICON[c.id]} on={ctx === c.id} title={c.label} onClick={() => setCtx(c.id)}>{CONTEXT_TEXT[c.id]}</Option>
          ))}
        </div>
        {askType && (
          <section className="stack gap-16" aria-labelledby="pref-q">
            <div className="stack gap-8">
              <h2 id="pref-q" className="q" style={{ fontSize: 26 }}>What would you prefer for this morning?</h2>
              <p className="help" style={{ fontSize: 17 }}>Choose one of your breakfast types.</p>
            </div>
            <div className="grid-2" style={{ gap: 16 }} role="radiogroup" aria-labelledby="pref-q">
              {PREFERENCES.filter(p => types.includes(p.id)).map(p => (
                <button key={p.id} type="button" className={`tile${pref === p.id ? ' on' : ''}${open[p.id] ? '' : ' unavailable'}`} role="radio" aria-checked={pref === p.id}
                  aria-disabled={!open[p.id]} aria-describedby={why === p.id ? 'type-why' : undefined}
                  onClick={() => { if (open[p.id]) { setPref(p.id); setWhy(null); } else setWhy(p.id); }}>
                  {open[p.id] ? <Tick on={pref === p.id} /> : <span className="tile-na"><Icon name="info" size={14} stroke={2} />Not available</span>}
                  <span className="ico"><Icon name={PREF_ICON[p.id]} size={24} stroke={1.6} /></span>
                  <span className="stack" style={{ gap: 4, marginTop: 'auto' }}>
                    <span style={{ fontWeight: 600, fontSize: 18, lineHeight: 1.25 }}>{PREF_TITLE[p.id]}</span>
                    <span className="help" style={{ fontSize: 15.5 }}>{PREF_SHORT[p.id]}</span>
                  </span>
                </button>
              ))}
            </div>
            {why && <div id="type-why" className="note" role="status"><Icon name="info" size={18} stroke={1.8} style={{ flex: 'none' }} /><span><b>{PREF_TITLE[why]}:</b> {TYPE_UNAVAILABLE}</span></div>}
          </section>
        )}
        {ctx && !ctxOpen && (
          <div className="banner-warn" role="status"><Icon name="info" size={18} stroke={2} color="var(--warn)" style={{ flex: 'none' }} />
            <span>No suitable breakfast is available for a {contextLabel(ctx)} with your dietary restrictions or allergens. Please choose another kind of morning, or <Link to="/me" className="link" style={{ color: 'inherit' }}>review your profile</Link>.</span></div>
        )}
      </main>
      <Footer><button className="btn" disabled={!ctx || !ctxOpen || (askType && !pref)} onClick={go}><Go>See my Morning Box</Go></button></Footer>
    </Screen>
  );
}

/* ---------- Your Morning Box (style-1 P09) ---------- */
export function MorningBox() {
  const { iso } = useParams();
  const { state, set, plan } = usePlan();
  const nav = useNavigate();
  const notice = useLocation().state?.notice;   // why checkout sent the customer back to this morning
  const day = plan.days[iso];
  const key = profileKey(state.profile);
  useEffect(() => {
    if (!day?.context) return;
    if (!day.options) {
      const options = recommendDay(state.profile, day.context, day.preference);
      set(s => { if (s.plan.days[iso]) { s.plan.days[iso].options = options; s.plan.days[iso].profileKey = key; } });
    } else if (!day.saved && day.profileKey && day.profileKey !== key) {
      /* The profile was edited from this morning (e.g. after "no safe match"): plan it again. */
      const options = recommendDay(state.profile, day.context, day.preference);
      set(s => { if (s.plan.days[iso]) s.plan.days[iso] = { ...s.plan.days[iso], options, which: 'primary', cfg: options.none ? null : options.primary, profileKey: key }; });
    }
  }, [iso, day?.options, day?.context, key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!day) return <Navigate to={`/plan/day/${iso}/context`} replace />;
  /* The breakfast type picked for this morning was removed from the profile: pick again. */
  if (!day.saved && needsPreference(state.profile, day.preference) && day.preference) return <Navigate to={`/plan/day/${iso}/context`} replace />;
  if (!day.cfg) return orderingUnavailable(state.profile) ? <Navigate to="/plan/dates" replace /> : <NoMatch iso={iso} />;

  const profile = state.profile;
  const cfg = day.cfg;
  const price = dayPrice(cfg, profile);
  const other = day.options ? (day.which === 'primary' ? day.options.alternative : day.options.primary) : null;

  const switchOption = () => { if (day.which === 'primary') track('another_option_viewed'); set(s => {
    const dd = s.plan.days[iso];
    dd.which = dd.which === 'primary' ? 'alternative' : 'primary';
    dd.cfg = structuredClone(dd.options[dd.which]);
    dd.saved = false;
  }); };

  const matched = [eatingLabel(profile.eatingStyle), prefLabel(profile.preferences.find(p => cfg.recipeId.startsWith(p)) || '').replace(' Breakfast', ''), contextLabel(day.context), ...profile.dietary.map(dietLabel), ...profile.allergies.map(a => `${allergyLabel(a).split(' /')[0]}-free`)].filter(Boolean);

  return (
    <Screen>
      <TopBar back={`/plan/day/${iso}/context`} close={null}><span className="topbar-title">{dayComma(iso)} – {contextLabel(day.context)}</span></TopBar>
      <main className="screen-main" style={{ paddingTop: 8, gap: 20 }}>
        {plan.dates.length > 1 && <MorningPills dates={plan.dates.map(dateInfo)} active={iso} done={plan.dates.filter(x => plan.days[x]?.saved)} />}
        {notice && <div className="note" role="status"><Icon name="alert" size={20} stroke={1.6} style={{ flex: 'none' }} /><span>{notice} Your other mornings are unchanged.</span></div>}
        <div className="stack gap-8">
          <span className="eyebrow row" style={{ justifyContent: 'flex-start', gap: 10 }}><Icon name="sparkle" size={18} stroke={1.6} color="var(--espresso)" />{day.which === 'primary' ? 'Your Morning Box' : 'Another option for you'}<InfoTip label="Why this breakfast">Matched to: {matched.join(', ')}</InfoTip></span>
          <h1 className="h-display" style={{ fontSize: 34 }}>{boxName(cfg)}</h1>
        </div>

        <div style={{ position: 'relative', borderRadius: 26, background: 'linear-gradient(160deg, #F6EBD8, #EBDcC3)', padding: boxPhoto(cfg.recipeId) ? 0 : '62px 16px 24px', overflow: 'hidden' }}>
          <span className="badge-float" style={{ top: 16, left: 16 }}><Icon name="shield" size={18} stroke={1.7} />Safe for your profile</span>
          {boxPhoto(cfg.recipeId) && <img src={boxPhoto(cfg.recipeId)} alt={`${boxName(cfg)}: ${cfg.components.map(componentName).join(', ')}`} style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover' }} />}
          {!boxPhoto(cfg.recipeId) && <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(cfg.components.length, 5)}, minmax(0, 1fr))`, gap: 8, textAlign: 'center' }} aria-hidden="true">
            {cfg.components.map(id => (
              <div key={id} className="stack" style={{ alignItems: 'center', gap: 8, minWidth: 0 }}>
                <span style={{ width: '100%', maxWidth: 58, aspectRatio: '1', borderRadius: 18, background: 'rgba(255,255,255,.75)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon name={componentIcon(id)} size={28} stroke={1.5} /></span>
                <span className="xs strong" style={{ fontSize: 12, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{componentName(id).replace(/^Halal /, '').split(' ').slice(-1)[0]}</span>
              </div>
            ))}
          </div>}
        </div>

        <BoxEditor cfg={cfg} profile={profile} onChange={c => set(s => { s.plan.days[iso].cfg = c; s.plan.days[iso].saved = false; })} />

        {containsAllergens(cfg, profile).length > 0 && (
          <span className="xs" style={{ marginTop: -8 }}>Contains: {containsAllergens(cfg, profile).join(', ')} <InfoTip label="About allergens">Prepared in a kitchen that handles other allergens, so traces can’t be ruled out. <Link to="/legal/allergens" className="link" style={{ color: 'inherit' }}>Allergen information</Link></InfoTip></span>
        )}

        {cfg.substitutions?.length > 0 && (
          <div className="note"><Icon name="shield" size={20} stroke={1.6} style={{ flex: 'none' }} />
            <span>Adjusted for you: {cfg.substitutions.map(s => `${componentName(s.to)} instead of ${componentName(s.from)}`).join('; ')}.</span></div>
        )}

        {other && (
          <button type="button" onClick={switchOption} className="row" aria-label="Show another option"
            style={{ textAlign: 'left', cursor: 'pointer', background: 'var(--sand-soft)', border: 0, borderRadius: 24, padding: '16px 20px' }}>
            <span className="stack" style={{ gap: 4 }}>
              <span className="eyebrow grey" style={{ letterSpacing: '.14em' }}>{day.which === 'primary' ? 'Another option for you' : 'Back to your first match'}</span>
              <span className="strong" style={{ fontSize: 18 }}>{boxName(other)}</span>
            </span>
            <Icon name="chevron" size={20} stroke={1.8} />
          </button>
        )}
      </main>
      <Footer sheet>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <span className="stack"><span className="sm" style={{ fontSize: 15 }}>{sizeLabel(cfg.size)}{canChooseSize(cfg) ? ', from' : ''}</span><span style={{ font: '700 28px/1.15 var(--sans)' }}>AED {price.base + price.sizeAdj}</span></span>
          {PRICING.indicative && <span className="xs">Indicative pilot price</span>}
        </div>
        <button className="btn" onClick={() => nav(`/plan/day/${iso}/extras`)}><Go>Choose this breakfast</Go></button>
      </Footer>

    </Screen>
  );
}

/* ---------- Safe no-match (style-1 P21) ---------- */
function NoMatch({ iso }) {
  const { state, set, plan } = usePlan();
  const nav = useNavigate();
  const day = plan.days[iso];
  const p = state.profile;
  const skip = () => {
    const nextDates = plan.dates.filter(x => x !== iso);
    set(s => { s.plan.dates = nextDates; delete s.plan.days[iso]; });
    const next = nextDates.find(x => !plan.days[x]?.saved);
    nav(nextDates.length === 0 ? '/plan/dates' : next ? `/plan/day/${next}/context` : '/plan/summary');
  };
  return (
    <Screen>
      <TopBar back={`/plan/day/${iso}/context`} close={null}><span className="topbar-title">{dayComma(iso)} – {contextLabel(day.context)}</span></TopBar>
      <main className="screen-main center" style={{ alignItems: 'center', paddingTop: 36, gap: 24 }}>
        <span style={{ width: 96, height: 96, borderRadius: 999, background: 'var(--sand-soft)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="shield" size={34} stroke={1.5} />
        </span>
        <h1 className="h-display" style={{ fontSize: 31 }}>We couldn’t find a Morning Box that safely matches your requirements.</h1>
        <p className="help" style={{ fontSize: 17 }}>Your safety comes first, so we never relax your allergies or dietary needs to force a result.</p>
        <div className="card stack gap-12" style={{ width: '100%', textAlign: 'left', padding: 20 }}>
          <span className="eyebrow grey" style={{ letterSpacing: '.12em' }}>For this morning you selected</span>
          <div className="tags">
            <span className="tag">{eatingLabel(p.eatingStyle)}</span>
            {p.preferences.map(x => <span key={x} className="tag">{prefLabel(x).replace(' Breakfast', '')}</span>)}
            <span className="tag">{contextLabel(day.context)}</span>
            {p.dietary.map(x => <span key={x} className="tag warn">{dietLabel(x)}</span>)}
            {p.allergies.map(x => <span key={x} className="tag warn">{allergyLabel(x)}</span>)}
          </div>
        </div>
      </main>
      <Footer>
        <Link to="/profile/preferences?edit=plan" className="btn">Review my preferences</Link>
        <Link to={`/plan/day/${iso}/context`} className="btn-text" style={{ alignSelf: 'center' }}>Try a different morning context</Link>
        {plan.dates.length > 1 && <button className="btn-text" style={{ alignSelf: 'center', fontSize: 14, color: 'var(--text-3)' }} onClick={skip}>Skip {dateInfo(iso).label}</button>}
      </Footer>
    </Screen>
  );
}

/* ---------- Size & something extra (style-1 P11) ---------- */
export function Extras() {
  const { iso } = useParams();
  const { state, set, plan } = usePlan();
  const nav = useNavigate();
  const [moreBread, setMoreBread] = useState(false);
  const config = useConfig();
  const day = plan.days[iso];
  if (!day?.cfg) return <Navigate to={`/plan/day/${iso}/context`} replace />;
  const cfg = day.cfg;
  const groups = addonGroups(state.profile);
  const pastry = groups.find(g => g.id === 'pastry');
  const bread = groups.find(g => g.id === 'bread');
  const price = dayPrice(cfg, state.profile);

  const setSize = sz => set(s => { s.plan.days[iso].cfg.size = sz; s.plan.days[iso].saved = false; });
  const flavours = config.danishFlavours || [];
  const pastryQty = item => cfg.addons.find(a => a.item === item && !a.unit)?.qty || 0;
  const flavourOf = item => cfg.addons.find(a => a.item === item && !a.unit)?.flavour;
  const loaf = item => cfg.addons.find(a => a.item === item && a.unit);
  const setAddon = (group, item, unit, qty) => set(s => {
    const c = s.plan.days[iso].cfg;
    c.addons = c.addons.filter(a => !(a.item === item && (group === 'bread' ? !!a.unit : !a.unit)));
    const flavour = item === 'fruitDanish' ? (flavours.includes(flavourOf(item)) ? flavourOf(item) : flavours[0]) : null;
    if (qty > 0) c.addons.push(unit ? { group, item, unit, qty } : flavour ? { group, item, qty, flavour } : { group, item, qty });
    s.plan.days[iso].saved = false;
  });
  const setFlavour = f => set(s => { const a = s.plan.days[iso].cfg.addons.find(x => x.item === 'fruitDanish'); if (a) a.flavour = f; s.plan.days[iso].saved = false; });
  const save = () => {
    set(s => { s.plan.days[iso].saved = true; });
    const p2 = structuredClone(plan); p2.days[iso].saved = true;
    nav(afterSave(p2, iso));
  };
  const portionText = id => {
    const amount = componentPortion(id, cfg.size === 'standard' ? 'regular' : cfg.size);
    const noun = componentName(id).replace(/^Halal /, '').toLowerCase().split(' ').slice(-1)[0];
    if (/egg/.test(amount)) return amount;
    if (/pcs?$/.test(amount)) return amount.replace(/\s*pcs?$/, ` ${noun}${/pcs$/.test(amount) && !noun.endsWith('s') ? 's' : ''}`);
    return `${amount} ${noun}`;
  };
  const portions = cfg.components.map(portionText).join(', ');
  const breadItems = bread ? (moreBread ? bread.items : bread.items.slice(0, 2)) : [];

  return (
    <Screen>
      <TopBar back={`/plan/day/${iso}/box`} close={null}><span className="topbar-title">{dayComma(iso)} – {boxName(cfg)}</span></TopBar>
      <main className="screen-main" style={{ paddingTop: 8, gap: 16 }}>
        {plan.dates.length > 1 && <MorningPills dates={plan.dates.map(dateInfo)} active={iso} done={plan.dates.filter(x => plan.days[x]?.saved)} />}
        <div className="stack gap-8" style={{ gap: 8 }}>
          <h1 className="q">Choose your size</h1>
          <p className="help">Size changes the quantity, never what’s in your box.</p>
        </div>
        {canChooseSize(cfg) ? (
          <div className="seg tall" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }} role="radiogroup" aria-label="Size">
            {['light', 'regular', 'large'].map(sz => (
              <button key={sz} role="radio" aria-checked={cfg.size === sz} className={cfg.size === sz ? 'on' : ''} onClick={() => setSize(sz)}>
                <b className="row" style={{ gap: 8, fontWeight: 600 }}>{cfg.size === sz && <Icon name="check" size={16} stroke={2.2} />}{sizeLabel(sz)}</b>
                <span>AED {sizePrice(cfg, sz)}</span>
              </button>
            ))}
          </div>
        ) : <p className="note" style={{ margin: 0 }}>This ready-to-eat breakfast comes in one standard size.</p>}
        <p className="help" style={{ fontSize: 15.5, margin: 0 }}>{sizeLabel(cfg.size === 'standard' ? 'regular' : cfg.size)}: {portions}</p>

        {(pastry || bread) && <hr className="divider" style={{ margin: '8px 0' }} />}
        {(pastry || bread) && (
          <div className="stack" style={{ gap: 4 }}>
            <div className="row"><h2 className="q" style={{ fontSize: 26 }}>Add something extra</h2><span className="tag" style={{ fontSize: 14, fontWeight: 500 }}>Optional</span></div>
            <p className="help">Fresh from the bakery, packed separately.</p>
          </div>
        )}

        {pastry && (
          <section className="stack gap-10">
            <span className="eyebrow grey" style={{ letterSpacing: '.1em', fontWeight: 500 }}>Pastry</span>
            <div className="card list" style={{ padding: '4px 16px' }}>
              {offeredPastries(pastry.items, flavours).map(item => (
                <div key={item}>
                  <div className="list-row">
                    <span className="ci"><Icon name="croissant" size={22} stroke={1.5} /></span>
                    <span className="stack" style={{ flex: 1 }}><span style={{ fontSize: 17, fontWeight: 500 }}>{componentName(item)}</span>
                      <span className="sm" style={{ fontSize: 15 }}>AED {addonPrice({ group: 'pastry', item, qty: 1 })} each</span></span>
                    {pastryQty(item) ? <Qty value={pastryQty(item)} max={9} label={componentName(item)} onChange={q => setAddon('pastry', item, null, q)} />
                      : <button type="button" className="add round" aria-label={`Add ${componentName(item)}`} onClick={() => setAddon('pastry', item, null, 1)}><Icon name="plus" size={20} stroke={1.6} /></button>}
                  </div>
                  {item === 'fruitDanish' && pastryQty(item) > 0 && <FlavourPicker value={flavourOf(item)} flavours={flavours} onChange={setFlavour} />}
                </div>
              ))}
            </div>
          </section>
        )}

        {bread && (
          <section className="stack gap-10">
            <div className="row"><span className="eyebrow grey" style={{ letterSpacing: '.1em', fontWeight: 500 }}>Bread to take home</span><span className="xs">Half or whole loaf</span></div>
            <div className="card list" style={{ padding: '4px 16px' }}>
              {breadItems.map(item => {
                const l = loaf(item);
                return (
                  <div key={item} className="list-row">
                    <span className="ci"><Icon name="bread" size={22} stroke={1.5} /></span>
                    <span className="stack" style={{ flex: 1 }}>
                      <span style={{ fontSize: 17, fontWeight: 500 }}>{componentName(item)}</span>
                      <LoafPicker name={componentName(item)} unit={l?.unit}
                        prices={{ half: addonPrice({ group: 'bread', item, unit: 'half', qty: 1 }), whole: addonPrice({ group: 'bread', item, unit: 'whole', qty: 1 }) }}
                        onPick={u => setAddon('bread', item, u, l?.qty || 1)} />
                      {l && <span className="loaf-qty"><Qty value={l.qty} max={9} label={componentName(item)} onChange={q => setAddon('bread', item, l.unit, q)} /></span>}
                    </span>
                  </div>
                );
              })}
            </div>
            {bread.items.length > 2 && !moreBread && (
              <button type="button" className="btn-text" style={{ alignSelf: 'flex-start', textDecoration: 'none', color: 'var(--text-3)' }} onClick={() => setMoreBread(true)}>+ {bread.items.length - 2} more bread{bread.items.length - 2 > 1 ? 's' : ''}</button>
            )}
          </section>
        )}
      </main>
      <Footer sheet compact>
        <span className="price-sum">
          <span className="sm">{price.addons ? `Incl. extras AED ${price.addons}` : 'Breakfast'}</span>
          <span className="total">AED {price.total}</span>
        </span>
        <button className="btn" onClick={save}>Save this morning</button>
      </Footer>
    </Screen>
  );
}

/* ---------- Next morning (style-1 P12) ---------- */
export function NextMorning() {
  const { iso } = useParams();
  const { set, plan, infos } = usePlan();
  const nav = useNavigate();
  const [choice, setChoice] = useState('same');
  const i = plan.dates.indexOf(iso);
  const prevIso = plan.dates[i - 1];
  const prev = plan.days[prevIso];
  if (!prev?.saved) return <Navigate to={`/plan/day/${iso}/context`} replace />;
  const remaining = plan.dates.filter(d => d !== prevIso && !plan.days[d]?.saved);

  const go = () => {
    if (choice === 'different') return nav(`/plan/day/${iso}/context`);
    if (choice === 'all') {
      /* Copy the saved morning to every morning still to plan, then review them together. */
      set(s => { remaining.forEach(d => { s.plan.days[d] = { ...structuredClone(prev), saved: true, copied: true }; }); });
      return nav('/plan/summary');
    }
    const p2 = structuredClone(plan);
    p2.days[iso] = { ...structuredClone(prev), saved: true, copied: true };
    set(s => { s.plan.days[iso] = p2.days[iso]; });
    nav(afterSave(p2, iso));
  };

  return (
    <Screen>
      <TopBar back={`/plan/day/${prevIso}/extras`} close={null}><span className="topbar-title">Morning {i + 1} of {plan.dates.length}</span></TopBar>
      <main className="screen-main" style={{ paddingTop: 8, gap: 24 }}>
        <MorningPills dates={infos} active={iso} done={plan.dates.filter(x => plan.days[x]?.saved)} />
        <div className="banner-ok" role="status">
          <Icon name="check" size={22} stroke={2} />
          <span style={{ fontSize: 16, lineHeight: 1.35 }}><b>{dateInfo(prevIso).long} saved.</b></span>
        </div>
        <RuledDate eyebrow="Next up">{dateInfo(iso).long}</RuledDate>
        <h1 className="q">How should we plan this morning?</h1>
        <div className="stack gap-16" role="radiogroup">
          <Option icon="copy" on={choice === 'same'} title="Same as previous day" onClick={() => setChoice('same')} />
          {remaining.length > 1 && (
            <Option icon="repeat" on={choice === 'all'} title={`Same for all ${remaining.length} remaining mornings`} onClick={() => setChoice('all')} />
          )}
          <Option icon="sparkle" on={choice === 'different'} title="Choose a different morning" onClick={() => setChoice('different')} />
        </div>
      </main>
      <Footer><button className="btn" onClick={go}><Go>{choice === 'all' ? 'Review my mornings' : `Continue with ${dayComma(iso)}`}</Go></button></Footer>
    </Screen>
  );
}

/* ---------- Weekly summary (style-1 P13) ---------- */
const NUM = ['', 'One morning', 'Two mornings', '3 mornings', '4 mornings', '5 mornings', '6 mornings', '7 mornings'];
export function WeeklySummary() {
  const { state, set, plan } = usePlan();
  const remove = iso => set(s => { s.plan.dates = s.plan.dates.filter(x => x !== iso); delete s.plan.days[iso]; });
  const nav = useNavigate();
  useEffect(() => { track('summary_viewed'); }, []);
  const expiredNote = usePruneExpired();
  const rows = plan.dates.filter(d => plan.days[d]?.saved);
  /* Saved mornings are re-checked whenever the profile changes: safety always comes first, and a
     breakfast that no longer fits the eating style or preferences would be refused at payment. */
  const unsafeSaved = rows.filter(d => unsafeComponents(plan.days[d].cfg, state.profile).length || !stillOffered(plan.days[d].cfg, state.profile));
  useEffect(() => {
    if (!unsafeSaved.length) return;
    set(s => {
      unsafeSaved.forEach(d => {
        const day = s.plan.days[d];
        const options = recommendDay(s.profile, day.context, day.preference);
        s.plan.days[d] = { ...day, options, which: 'primary', cfg: options.none ? null : options.primary, saved: false, changed: true, profileKey: profileKey(s.profile) };
      });
    });
  }, [unsafeSaved.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!plan.dates.length) return <Navigate to={state.orders.length ? '/today' : '/plan/dates'} replace />;
  if (orderingUnavailable(state.profile)) return <Navigate to="/plan/dates" replace />;
  const unsaved = plan.dates.find(d => !plan.days[d]?.saved);
  /* Multi-day discount is known here; the first-order discount is confirmed at review, once signed in. */
  const priced = priceOrder('personal', rows.map(d => ({ date: d, gross: dayPrice(plan.days[d].cfg, state.profile).total, boxes: 1 })));
  const prices = rows.map(d => priced.days.find(x => x.date === d));
  const total = priced.total;
  const signedIn = !!(state.session && state.user);
  const firstOffer = DISCOUNTS.firstOrder.enabled && DISCOUNTS.firstOrder.personal && !state.orders.length && !(state.businessOrders || []).length;
  const nextTier = [...DISCOUNTS.multiDay.tiers].reverse().find(t => t.min > rows.length && t.pct > (prices[0]?.lines[0]?.pct || 0));
  const discountHint = priced.discount > 0
    ? `Multi-day discount (${pctText(prices[0].lines[0].pct)}): you save AED ${aed(priced.discount)}.`
    : null;

  return (
    <Screen>
      {/* A fixed step back (the last planned morning), not history: Delivery's Back opens this screen, so history
          would bounce between the two. */}
      <TopBar back={rows.length ? `/plan/day/${rows[rows.length - 1]}/extras` : '/plan/dates'} close={null}><span className="topbar-title">Your mornings</span></TopBar>
      <main className="screen-main" style={{ paddingTop: 8, gap: 16 }}>
        <div className="stack gap-10" style={{ marginBottom: 4 }}>
          <span className="eyebrow">{unsaved ? 'Almost planned' : 'All planned'}</span>
          <h1 className="h-display" style={{ fontSize: 34 }}>{rows.length === 1 ? 'Your morning,' : `${NUM[rows.length] || `${rows.length} mornings`},`} beautifully sorted.</h1>
        </div>
        {expiredNote && <div className="note" role="status"><Icon name="clock" size={20} stroke={1.6} style={{ flex: 'none' }} /><span>{expiredNote}</span></div>}
        {rows.map((iso, k) => {
          const day = plan.days[iso];
          const d = dateInfo(iso);
          const details = [canChooseSize(day.cfg) ? sizeLabel(day.cfg.size) : 'Standard size', day.cfg.addons.length ? `+ ${extrasLine(day.cfg.addons)}` : null].filter(Boolean).join(', ');
          return (
            <article key={iso} className="card row" style={{ alignItems: 'flex-start', gap: 16, padding: 16 }}>
              <span className="datebox"><span className="wd">{d.wd}</span><span className="dn">{d.day}</span><span className="mo">{d.mon}</span></span>
              <span className="stack" style={{ flex: 1, gap: 3, minWidth: 0 }}>
                <span className="row" style={{ alignItems: 'baseline', gap: 10 }}>
                  <span className="strong" style={{ fontSize: 18, lineHeight: 1.3 }}>{boxName(day.cfg)}</span>
                  <span className="money" style={{ fontSize: 18, whiteSpace: 'nowrap' }}>{prices[k].discount > 0 && <s className="xs" style={{ color: 'var(--text-3)', marginRight: 6 }}>{aed(prices[k].gross)}</s>}AED {aed(prices[k].food)}</span>
                </span>
                <span className="help" style={{ fontSize: 15 }}>{details}</span>
                <span className="row" style={{ justifyContent: 'flex-start', gap: 16 }}>
                  <Link to={`/plan/day/${iso}/box`} className="link" style={{ minHeight: 40, display: 'inline-flex', alignItems: 'center' }} aria-label={`Edit ${dateInfo(iso).label}`}>Edit</Link>
                  <button type="button" className="link" style={{ minHeight: 40, color: 'var(--text-3)', textDecorationColor: 'var(--line)' }} onClick={() => remove(iso)} aria-label={`Remove ${dateInfo(iso).label}`}>Remove</button>
                </span>
              </span>
            </article>
          );
        })}
        {plan.dates.some(d => plan.days[d]?.changed && !plan.days[d]?.saved) && (
          <div className="note"><Icon name="shield" size={20} stroke={1.6} style={{ flex: 'none' }} />
            <span>Some mornings no longer match your current profile, so we updated them. Check {plan.dates.filter(d => plan.days[d]?.changed && !plan.days[d]?.saved).map(d => dateInfo(d).label).join(', ')} before continuing.</span></div>
        )}
        {unsaved
          ? <Link to={plan.days[unsaved]?.cfg ? `/plan/day/${unsaved}/box` : `/plan/day/${unsaved}/context`} className="btn-secondary">Plan {dateInfo(unsaved).label}</Link>
          : <Link to="/plan/dates" className="row" style={{ justifyContent: 'flex-start', gap: 12, textDecoration: 'none', fontSize: 17, fontWeight: 500, padding: '10px 4px', minHeight: 44 }}><Icon name="plus" size={20} stroke={1.6} />Add another morning</Link>}
      </main>
      <Footer sheet>
        <div className="stack gap-4">
          <div className="row sm" style={{ fontSize: 15 }}><span>{rows.length} morning{rows.length === 1 ? '' : 's'}</span><span>{priced.fee > 0 ? `Delivery AED ${aed(priced.fee)}` : 'Free delivery'}</span></div>
          <div className="row"><span className="strong" style={{ fontSize: 18 }}>Total</span><span style={{ font: '700 28px/1.15 var(--sans)' }}>AED {aed(total)}</span></div>
          {discountHint && <span className="xs" style={{ color: 'var(--ok)', fontWeight: 600 }}>{discountHint}</span>}
          {DISCOUNTS.multiDay.enabled && DISCOUNTS.multiDay.personal && nextTier && <span className="xs">Plan {nextTier.min} or more mornings to save {pctText(nextTier.pct)}.</span>}
          {firstOffer && <span className="xs">New to Morning Box? Your first morning is {pctText(DISCOUNTS.firstOrder.pct)} off, applied at checkout.</span>}
        </div>
        <button className="btn" disabled={!!unsaved || !rows.length}
          onClick={() => nav(signedIn ? '/checkout/delivery' : '/sign-in?next=/checkout/delivery')}>
          <Go>{signedIn ? 'Continue to delivery' : 'Secure my mornings'}</Go>
        </button>
        {!signedIn && <span className="hint" style={{ justifyContent: 'center', fontSize: 15 }}><Icon name="lock" size={18} stroke={1.6} />Your plan is saved while you sign in.</span>}
      </Footer>
    </Screen>
  );
}
