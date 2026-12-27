'use strict';

/* 配置カレンダー(現場・人員配置カレンダー/勤務配置管理)モジュール
 *
 * ■ 統合前提の作り
 *   このファイルは「社員ポータル本体へそのまま持ち込める部品」として書いている。
 *   グローバルへ出すのは window.AssignmentCalendar 1つだけで、Supabaseのキーも
 *   セッションも自前では持たない。呼び出し側(=いまはStandaloneシェル、統合後は
 *   webapp/employee-app/app.js)から rpc() と社員番号を渡してもらう。
 *
 *     AssignmentCalendar.mount(rootElement, {
 *         rpc: (name, params) => Promise,   // ポータル本体の rpc() をそのまま渡す
 *         employeeCode: '0001',
 *         employeeName: '関口 翔太',
 *         onOpenSite: (siteId) => {},       // 将来の現場管理アプリへの遷移(任意)
 *         defaultView: 'month' | 'me',
 *         initialDate: '2026-09-05',        // 省略時は今日。ホームウィジェットからの遷移で使う
 *     });
 *
 *   統合時にこのファイルを書き換える必要はない(app.jsから上記の形で呼ぶだけ)。
 *
 * ■ 表示の設計方針
 *   実運用のLifeBearは、月表示の1日セルに現場が5件+「+9」まで並ぶ密度で、
 *   管理者はスクロールせずに翌日以降の現場状況を把握している。一般的なカレンダーUIの
 *   ような余白の大きい月表示にすると、この運用がそのまま成立しなくなる。
 *   そのため「1日セルに何件入るか」を最優先の制約として実装している。
 */

(function () {
    const WEEK_LABELS = ['月', '火', '水', '木', '金', '土', '日'];
    // 月表示のセルは1日あたり54px程度しかないため、六曜は1文字へ縮める
    // (日別詳細では「先勝」のように正式名で出す)。
    const ROKUYOU_SHORT = { '先勝': '先', '友引': '友', '先負': '負', '仏滅': '仏', '大安': '大', '赤口': '赤' };
    const DOW_JP = ['日', '月', '火', '水', '木', '金', '土'];
    const CACHE_KEY = 'assignment_calendar_my_cache';

    // 職長は assignment_members.role へ文字列で入る。サーバー側の警告判定
    // (assignment_validate_day の no_leader)が role ILIKE '%職長%' を見ているため、
    // 画面から付ける文字列もここに固定して両者がずれないようにする。
    const LEADER_ROLE = '職長';

    // 現場の稼働形態。「協力会社が入る現場」をひとまとめにすると実態と合わない。
    //   通常       … 自社社員＋(必要なら)協力会社の応援。これまでどおり。
    //   下請け応援 … その日だけ自社が行けず、協力会社に応援で入ってもらう。
    //                何人来るかは自社で把握しているので外注人工として数える。
    //   下請け請負 … 現場を丸ごと協力会社へ請負で渡している。人数は把握して
    //                いないことがあるので人工には入れず、「現場日」で数える。
    // 色は既存の種別色(青・黄緑・緑・濃青緑・オレンジ)と重ならない濃紫と濃ピンク。
    // 応援と請負は色相を大きく離し、さらに必ず文字バッジも出す(色だけに頼らない)。
    const WORK_MODES = {
        normal: { label: '通常', short: '', color: null, cls: '' },
        sub_support: { label: '下請け応援', short: '応援', color: '#5e35b1', cls: 'ac-mode-support' },
        sub_contract: { label: '下請け請負', short: '請負', color: '#c2185b', cls: 'ac-mode-contract' },
    };
    // 旧データ・旧APIとの互換。work_mode が無い場合は is_subcontracted から読み替える
    // (以前の is_subcontracted=true は「協力会社の人数を数える」＝下請け応援に相当)。
    function modeOf(s) {
        const m = s && s.work_mode;
        if (m && WORK_MODES[m]) return m;
        return (s && s.is_subcontracted) ? 'sub_support' : 'normal';
    }
    function modeInfo(s) { return WORK_MODES[modeOf(s)]; }
    // 現場・社員を指定しない簡易メモ(2026-09-14追加)専用の色。既存の種別色(通常/常傭/応援等)と
    // 重ならないニュートラルなグレーにし、メモだと一目で分かるようにする。
    const MEMO_COLOR = '#6b7280';
    // 月表示のタグ・日別の左帯・種別バッジで共通に使う色。
    function modeColor(s) { return (s && s.is_memo) ? MEMO_COLOR : (modeInfo(s).color || (s && s.color) || '#1a73e8'); }
    function isLeaderRole(role) { return !!role && String(role).includes(LEADER_ROLE); }

    // 人の区分。色だけに頼らず必ず文字も出す(色覚差への配慮)。
    //
    // 2026-09-02: 表示の元を row_role(その配置での役割)へ変更した。
    // row_role は「配置を作るときに選んだ種別」を初期値とし、個人ごとの当日設定が
    // あればそれを最優先する(社員マスターは種別に枠が無いときのフォールバック)。
    // 種別「事務仕事」の現場に入れた人はその行で事務、と画面上そのまま読める。
    const ROLE_LABELS = {
        craft: { key: 'own-field', label: '職人' },
        office: { key: 'own-office', label: '事務' },
        sales: { key: 'own-sales', label: '営業' },
        doba: { key: 'own-doba', label: '土場' },
        haul: { key: 'own-haul', label: '運搬' },
        other: { key: 'own-other', label: 'その他' },
    };
    // 外注の役割。数え方は assignment_kind('work'/'haul')で決まる。
    // 将来ほかの役割を足すときは、ここに1行足し、集計側の扱いも一緒に決める。
    const SUB_ROLES = [
        { kind: 'work', role: '', label: '外注作業' },
        { kind: 'haul', role: 'haul', label: '運搬' },
    ];
    // 半日入力を毎回時刻で打たなくて済むようにする。時間は現場の予定時間に合わせる。
    const SUB_SLOTS = [
        { key: 'all', label: '終日' },
        { key: 'am', label: '午前' },
        { key: 'pm', label: '午後' },
        { key: 'custom', label: '時間指定' },
    ];
    const NOON_END = '12:00';
    const NOON_START = '13:00';
    function slotTimes(key, sched) {
        const st = (sched && sched.start_time) || '08:00';
        const en = (sched && sched.end_time) || '17:00';
        if (key === 'am') return { start_time: st, end_time: NOON_END };
        if (key === 'pm') return { start_time: NOON_START, end_time: en };
        // 終日は時刻を持たせない(現場の予定時間をそのまま使う)
        return { start_time: '', end_time: '' };
    }
    function slotOf(sub, sched) {
        if (!sub.start_time && !sub.end_time) return 'all';
        const am = slotTimes('am', sched);
        const pm = slotTimes('pm', sched);
        if (sub.start_time === am.start_time && sub.end_time === am.end_time) return 'am';
        if (sub.start_time === pm.start_time && sub.end_time === pm.end_time) return 'pm';
        return 'custom';
    }
    function subRoleLabel(sub) {
        const r = SUB_ROLES.find((x) => x.kind === (sub.assignment_kind || 'work'));
        return r ? r.label : '外注作業';
    }
    function subSlotLabel(sub, sched) {
        const k = slotOf(sub, sched);
        if (k === 'custom') return `${sub.start_time || ''}〜${sub.end_time || ''}`;
        return (SUB_SLOTS.find((x) => x.key === k) || {}).label || '終日';
    }

    function memberRoleTag(m) {
        const isSub = m.member_type === 'subcontractor' || m.member_type === 'subcontractor_company';
        if (isSub) {
            return ((m.assignment_kind || 'work') === 'haul')
                ? { key: 'sub-haul', label: '外注運搬' }
                : { key: 'sub-field', label: '外注' };
        }
        // その配置が運搬なら、その行は運搬として見せる(人数は日単位で別途判定)。
        if ((m.assignment_kind || 'work') === 'haul') return ROLE_LABELS.haul;
        const role = m.row_role || m.day_role;
        const r = ROLE_LABELS[role];
        if (!r) return ROLE_LABELS.craft;
        // 「その他」は何のその他かを出す(ラーメン店・研修など)
        if (role === 'other' && m.headcount_role_label) {
            return { key: r.key, label: m.headcount_role_label };
        }
        return r;
    }

    // ---------------------------------------------------------------
    // 小さなユーティリティ
    // ---------------------------------------------------------------
    function pad(n) { return String(n).padStart(2, '0'); }

    // new Date().toISOString() はUTCになるため、深夜0〜9時JSTに「今日」が前日へずれる。
    // 配置は日本時間の暦日で運用するので、今日の判定は必ずこの関数を通す。
    function todayJST() {
        const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    }
    function ymd(date) { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; }
    function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
    function addDays(s, n) { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); }
    function dowOf(s) { return parseYmd(s).getDay(); }
    function labelDate(s) { const d = parseYmd(s); return `${d.getMonth() + 1}月${d.getDate()}日(${DOW_JP[d.getDay()]})`; }

    // 六曜は rokuyou.js が計算する。読み込まれていない場合は表示しないだけで、
    // カレンダーの他の機能は通常どおり動く(統合作業の順序に依存させない)。
    function rokuyouOf(dateStr) {
        try {
            const R = (typeof window !== 'undefined' && window.Rokuyou) || null;
            return R ? R.of(dateStr) : '';
        } catch (_) { return ''; }
    }

    function el(tag, className, text) {
        const n = document.createElement(tag);
        if (className) n.className = className;
        if (text !== undefined && text !== null) n.textContent = String(text);
        return n;
    }

    // 背景色の明度から文字色を決める。カテゴリ色は管理者が自由に変えられるため、
    // 黄色系を選ばれても文字が読めなくならないようにする。
    function isLightColor(hex) {
        const h = String(hex || '').replace('#', '');
        if (h.length !== 6) return false;
        const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
        return (0.299 * r + 0.587 * g + 0.114 * b) > 176;
    }

    // ---------------------------------------------------------------
    // 本体
    // ---------------------------------------------------------------
    function mount(root, ctx) {
        const rpc = ctx.rpc;
        const me = ctx.employeeCode;
        const store = ctx.storage || window.localStorage;

        const today = todayJST();
        // ホームウィジェット等から「この日を開いてほしい」と指定された日付。
        // 実在しない日付(2028-13-99 のような形だけ合った値)は無視して、
        // これまでどおり今日から始める。
        const asked = String(ctx.initialDate || '');
        const askedOk = /^\d{4}-\d{2}-\d{2}$/.test(asked)
            && new Date(`${asked}T00:00:00Z`).toISOString().slice(0, 10) === asked;
        const wanted = askedOk ? asked : today;
        const state = {
            view: ctx.defaultView || 'month',
            year: Number(wanted.slice(0, 4)),
            month: Number(wanted.slice(5, 7)),
            selected: wanted,
            // スクロール時に上部へ残す1週間の起点(月曜)。月では区切らない。
            weekStart: null,
            // 月表示・週ストリップの両方がここだけを見る日付ごとのキャッシュ。
            // 別々に持つと「月表示には出るが週ストリップには出ない」ズレが起きる。
            cache: { schedules: new Map(), holidays: new Map(), counts: new Map(), loaded: new Set() },
            month_data: null,
            day_data: null,
            issues: null,
            issuesOpen: false,   // 警告を開いているか(既定は畳む。一覧性を優先する)
            memberOpen: {},      // 現場ID -> 社員名を全員出しているか
            confirmation: null,
            categories: [],
            employees: [],
            isAdmin: false,
            // 2026-09-01 権限仕様変更: 配置の追加・編集・移動・並び替えは認証済み社員なら
            // 誰でも行える。isAdmin は「影響範囲の大きい操作」だけの門番として残す。
            canEdit: false,
            showNames: false,
            maxChipsOverride: null,   // null = 画面の高さから自動計算
            mine: [],
            offline: false,
            // 日別配置の連続タイムライン用。日付ごとのデータを貯めて使い回す。
            days: new Map(),
            tl: { from: null, to: null },
            // スマホ/タブレットの表示状態(2026-09-05)。
            //   day   = コンパクトな週表示 + 日別配置の連続スクロール(既定)
            //   month = 1か月のカレンダー全体(必要なときだけ開く)
            // スマホで最初に見たいのは配置一覧なので、開いた直後は day から始める。
            // 月全体は上部バーの「月表示」か、上部を下へ引く操作で開く。
            mobileMode: 'day',
            // 手元にある月データがどの年月のものか(月表示へ戻るときの読み直し判定)
            monthLoaded: null,
        };

        root.classList.add('ac-root');
        root.innerHTML = '';
        const elHeader = el('div', 'ac-header');
        // 日別一覧を下までスクロールしても日付移動できるように、
        // 月グリッドとは別に「日付バー」を常に画面上部へ残す。
        // 月全体を固定すると画面を占領しすぎるので、1行(52px)だけにしている。
        //
        // 【重要】以前は position:sticky で留めていたが、iPhone実機では
        // 配置一覧を下へスクロールすると日付バーが画面外へ消えてしまっていた。
        // stickyは「最も近いスクロール祖先」を基準に効くため、ページ全体が
        // スクロールする構成では環境差で外れる。そこで、スクロールする領域を
        // .ac-bodywrap の内側だけに閉じ込め、ヘッダーと日付バーはその外に置く
        // 構造へ変更した(スクロールできない位置にあるので構造的に消えない)。
        // 上部に残すのは「別の日付ナビゲーション」ではなく、同じ月カレンダーが
        // 1週間ぶんに縮んだもの。日付だけの帯では現場名が見えず、
        // 「その日に何があるか」が分からないため実運用に足りなかった。
        const elWeekNav = el('div', 'ac-weeknav');
        const elWeekPrev = el('button', 'ac-datearrow', '‹');
        const elWeekTrack = el('div', 'ac-weektrack');
        const elWeekNext = el('button', 'ac-datearrow', '›');
        elWeekPrev.setAttribute('aria-label', '前の7日へ');
        elWeekNext.setAttribute('aria-label', '次の7日へ');
        elWeekPrev.addEventListener('click', () => shiftWeek(-1));
        elWeekNext.addEventListener('click', () => shiftWeek(1));
        // 週間表示の上に「月全体へ戻る」操作を1つ置く(2026-09-05)。
        // 週間表示に入ると1週間ぶんしか見えず、月全体へ戻る手段が無かった。
        const elWeekBar = el('div', 'ac-weekbar');
        const elWeekBack = el('button', 'ac-weekback', '▼ 月表示');
        elWeekBack.addEventListener('click', () => toggleMonthPanel());
        const elWeekLabel = el('div', 'ac-weeklabel');
        elWeekBar.append(elWeekBack, elWeekLabel);
        const elWeekRow = el('div', 'ac-weekrow');
        elWeekRow.append(elWeekPrev, elWeekTrack, elWeekNext);
        elWeekNav.append(elWeekBar, elWeekRow);
        elWeekNav.style.display = 'none';

        // 上部の固定エリアを下へ引くと月間カレンダーが開く(閉じるときは上へ引く)。
        // 週の横スワイプと取り合わないよう、縦の動きが横より明確に大きいときだけ効かせる。
        let barTouch = null;
        elWeekBar.addEventListener('touchstart', (e) => {
            const t = e.touches[0];
            barTouch = { x: t.clientX, y: t.clientY };
        }, { passive: true });
        elWeekBar.addEventListener('touchend', (e) => {
            if (!barTouch) return;
            const t = e.changedTouches[0];
            const dy = t.clientY - barTouch.y;
            const dx = Math.abs(t.clientX - barTouch.x);
            barTouch = null;
            if (Math.abs(dy) < 24 || dx > Math.abs(dy)) return;
            if (dy > 0 && state.mobileMode !== 'month') openMonthPanel();
            if (dy < 0 && state.mobileMode === 'month') closeMonthPanel();
        }, { passive: true });
        const elOffline = el('div', 'ac-offline', '通信できないため、端末に保存された最後の内容を表示しています');
        elOffline.style.display = 'none';
        const elBody = el('div', 'ac-bodywrap');
        const elToast = el('div', 'ac-toast');
        elToast.hidden = true;
        root.append(elHeader, elWeekNav, elOffline, elBody, elToast);

        // -----------------------------------------------------------
        // PCの左右(月カレンダー/選択日の一覧)の幅(2026-12-04 Shota要望)。
        // 縦長の画面や狭いウィンドウでは、片方が小さくて文字が読めない。使う人が
        // 「左を大きく/右を大きく」を選べるようにし、境目のドラッグで細かく動かせる。
        // 値は「左の割合(%)」だけを端末に覚えておく(再描画しても、開き直しても保つ)。
        // -----------------------------------------------------------
        const SPLIT_KEY = 'ac_wide_split_left_v1';
        const SPLIT_DEFAULT = 54;
        const SPLIT_MIN = 22;
        const SPLIT_MAX = 78;
        let wideSplit = SPLIT_DEFAULT;
        try {
            const saved = Number(store.getItem(SPLIT_KEY));
            if (Number.isFinite(saved) && saved >= SPLIT_MIN && saved <= SPLIT_MAX) wideSplit = saved;
        } catch (_) { /* 読めなければ既定の幅 */ }
        function applySplit() {
            const l = Math.round(wideSplit * 10) / 10;
            root.style.setProperty('--ac-cols', `minmax(0, ${l}fr) 14px minmax(0, ${Math.round((100 - l) * 10) / 10}fr)`);
        }
        function setSplit(v, persist) {
            wideSplit = Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, v));
            applySplit();
            if (persist) { try { store.setItem(SPLIT_KEY, String(wideSplit)); } catch (_) { /* 保存できなくても動かす */ } }
        }
        applySplit();
        // ポータルが広い画面で html を拡大しているときの拡大率(通常は1)。CSS の高さ・幅の計算に使う。
        function zoomFactor() {
            const z = parseFloat(getComputedStyle(document.documentElement).zoom);
            return Number.isFinite(z) && z > 0 ? z : 1;
        }
        function syncZoom() {
            const z = zoomFactor();
            if (root.style.getPropertyValue('--ac-zoom') !== String(z)) root.style.setProperty('--ac-zoom', String(z));
            return z;
        }
        syncZoom();
        // 左右の境目。ドラッグで幅を変え、ダブルクリックで元の幅に戻す。
        function makeSplitter() {
            const h = el('div', 'ac-splitter');
            h.title = 'ドラッグで左右の幅を変えられます(ダブルクリックで元に戻す)';
            h.setAttribute('role', 'separator');
            h.setAttribute('aria-orientation', 'vertical');
            h.addEventListener('pointerdown', (ev) => {
                ev.preventDefault();
                h.setPointerCapture(ev.pointerId);
                h.classList.add('ac-dragging');
                const cs = getComputedStyle(elBody);
                const rect = elBody.getBoundingClientRect();
                // マウス位置・要素の位置は拡大後の見た目の px、余白や境目の幅は CSS の px。拡大率でそろえる。
                const z = zoomFactor();
                const padL = (parseFloat(cs.paddingLeft) || 0) * z;
                const padR = (parseFloat(cs.paddingRight) || 0) * z;
                const inner = rect.width - padL - padR - 14 * z;   // 14 = 境目の幅
                const move = (e) => {
                    if (inner <= 0) return;
                    setSplit(((e.clientX - rect.left - padL - 7 * z) / inner) * 100, false);
                };
                const up = () => {
                    h.classList.remove('ac-dragging');
                    h.removeEventListener('pointermove', move);
                    h.removeEventListener('pointerup', up);
                    h.removeEventListener('pointercancel', up);
                    setSplit(wideSplit, true);
                    renderHeader();
                };
                h.addEventListener('pointermove', move);
                h.addEventListener('pointerup', up);
                h.addEventListener('pointercancel', up);
            });
            h.addEventListener('dblclick', () => { setSplit(SPLIT_DEFAULT, true); renderHeader(); });
            return h;
        }

        let toastTimer = null;
        function toast(msg) {
            elToast.textContent = msg;
            elToast.hidden = false;
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { elToast.hidden = true; }, 2600);
        }
        function fail(e) { toast(e && e.message ? e.message : '通信に失敗しました'); }

        // -----------------------------------------------------------
        // ヘッダー
        // -----------------------------------------------------------
        function renderHeader() {
            elHeader.innerHTML = '';
            if (state.view === 'me') {
                elHeader.append(el('div', 'ac-ym', '自分の予定'));
                elHeader.append(el('div', 'ac-spacer'));
                // 一般社員も「あの現場にいつ行ったか」を自分の履歴から探せるようにする
                // (検索対象はサーバー側で自分が入っている配置だけに絞られる)。
                elHeader.append(btn('🔍', openSearchSheet, 'ac-icon'));
                if (state.canEdit) elHeader.append(btn('配置表', () => { state.view = 'month'; render(); }));
                return;
            }
            const ym = el('div', 'ac-ym', `${state.year}年${state.month}月`);
            elHeader.append(
                btn('◀', () => shiftMonth(-1), 'ac-icon'),
                ym,
                btn('▶', () => shiftMonth(1), 'ac-icon'),
                btn('今日', goToday),
                btn('日付', openJumpSheet),
                // 月の延べ人工。画面を数字だらけにしないよう、押したときだけシートで出す。
                btn('月集計', openMonthTotalSheet),
            );
            if (isWide()) {
                // PCだけ: 左右どちらを大きく見るかを選ぶ(現在の幅に近いものが点灯する)。
                const seg = el('div', 'ac-seg');
                const presets = [['左を大きく', 70], ['ふつう', SPLIT_DEFAULT], ['右を大きく', 30]];
                const nearest = presets.reduce((a, b) => (Math.abs(b[1] - wideSplit) < Math.abs(a[1] - wideSplit) ? b : a));
                for (const [label, v] of presets) {
                    const b = btn(label, () => { setSplit(v, true); renderHeader(); }, 'ac-segbtn' + (v === nearest[1] ? ' ac-on' : ''));
                    b.title = v === SPLIT_DEFAULT ? '左右の幅を標準に戻します'
                        : (v > SPLIT_DEFAULT ? '月カレンダー(左)を広げ、一覧(右)を狭めます' : '選択日の一覧(右)を広げ、月カレンダー(左)を狭めます');
                    seg.append(b);
                }
                elHeader.append(seg);
            }
            elHeader.append(
                el('div', 'ac-spacer'),
                btn('🔍', openSearchSheet, 'ac-icon'),
                btn('☰', openMenuSheet, 'ac-icon'),
            );
        }
        function btn(label, onClick, extra) {
            const b = el('button', 'ac-hbtn' + (extra ? ' ' + extra : ''), label);
            b.addEventListener('click', onClick);
            return b;
        }

        // 月を切り替えたとき、どちら向きに動いたかを覚えておく。
        // 何の動きもなく中身だけ差し替わると、切り替わったこと自体が分かりにくい。
        let monthSlide = 0;
        function shiftMonth(delta) {
            let y = state.year, m = state.month + delta;
            if (m < 1) { m = 12; y -= 1; }
            if (m > 12) { m = 1; y += 1; }
            state.year = y; state.month = m;
            monthSlide = delta;
            syncSelectedToMonth();
            // 月を切り替える操作なので、スマホでは月全体表示に戻して見せる。
            if (!isWide() && state.view !== 'me') state.mobileMode = 'month';
            Promise.all([loadMonth(), loadDay()]).then(() => render({ resetScroll: true }));
        }

        // 月を移動したのに日別詳細だけ前の月の日付のまま、という状態を作らない。
        // 表示中の月に今日が含まれるならその日、含まれないなら1日を選ぶ。
        function syncSelectedToMonth() {
            const prefix = `${state.year}-${pad(state.month)}`;
            if (state.selected.startsWith(prefix)) return;
            const t = todayJST();
            state.selected = t.startsWith(prefix) ? t : `${prefix}-01`;
        }
        function goToday() {
            const t = todayJST();
            state.year = Number(t.slice(0, 4));
            state.month = Number(t.slice(5, 7));
            // 日別表示で見ているときは、今日の区画へ送る(表示状態は変えない)。
            if (!isWide() && state.view !== 'me' && state.mobileMode === 'day') { enterDayMode(t); return; }
            state.selected = t;
            Promise.all([loadMonth(), loadDay()]).then(() => render({ resetScroll: true }));
        }
        function jumpTo(dateStr) {
            state.view = 'month';
            // スマホは連続タイムライン。指定された日を含む日別表示へ入る。
            if (!isWide()) { enterDayMode(dateStr); return; }
            state.year = Number(dateStr.slice(0, 4));
            state.month = Number(dateStr.slice(5, 7));
            state.selected = dateStr;
            Promise.all([loadMonth(), loadDay()]).then(render);
        }

        // -----------------------------------------------------------
        // 1週間ストリップ(スクロール時に上部へ残る、縮んだ月カレンダー)
        //
        // 日付だけの帯では「その日に何があるか」が分からず、現場を確認するために
        // 結局スクロールで戻る必要があった。そこで、別のナビゲーションUIを足すのではなく
        // 月カレンダーの同じセル(現場名・色・+N)を1週間ぶんだけ残す形にした。
        //
        // 週は「月曜始まりの7日」だが、月では区切らない。8/31→9/1、12/31→1/1 も
        // 同じ連続した週として扱う(現在表示月という概念はヘッダーにだけ残す)。
        // -----------------------------------------------------------
        // 横スワイプのたびに作り直すと、位置合わせのスクロールを次のスワイプと
        // 誤認して週が飛ぶ。そこで前後4週ぶんを先に作っておき、端に近づいたときだけ
        // 作り直す(ふだんのスワイプは純粋な横スクロールで、DOMは動かさない)。
        const WEEK_SPAN = 4;                   // 中心の前後に何週ぶん作るか
        const WEEK_PANES = WEEK_SPAN * 2 + 1;
        // 週ストリップ1行ぶんの寸法。CSSの .ac-wchip / .ac-wnum / .ac-wmore と対で変える。
        const WEEK_CHIP_ROW = 15;   // チップ13px + 上マージン2px
        const WEEK_DAYNUM_H = 16;
        const WEEK_MORE_H = 12;     // 「+3」の行。常に確保して高さを安定させる
        const WEEK_CHIPS_TARGET = 5;
        let weekBase = null;      // トラックの中心にある週(月曜)
        let weekCentering = false;

        function mondayOf(iso) {
            const d = dowOf(iso);            // 0=日 .. 6=土
            return addDays(iso, d === 0 ? -6 : 1 - d);
        }

        // 週ストリップに使える高さ。固定領域が画面の30%を超えないように決める。
        // 週ストリップの高さ。
        //
        // 以前は「画面の30% − ヘッダー − 日別ヘッダー」で決めていたが、日別ヘッダーが
        // 人数サマリー2段+操作バーで高くなったぶん、実機では50px程度まで潰れて
        // 予定が2件しか見えず「その日に何があるか」が読めなかった(2026-09-04 実機指摘)。
        // 引き算で決めるのをやめ、「曜日+日付 / 予定5件 / +N」が入る高さを基準にする。
        // 上部が画面を占領しないよう、画面の35%を上限にする。
        function weekStripHeight() {
            const vh = (window.innerHeight || 700) / zoomFactor();
            const want = WEEK_DAYNUM_H + (WEEK_CHIP_ROW * WEEK_CHIPS_TARGET) + WEEK_MORE_H + 4;
            return Math.max(72, Math.min(want, Math.floor(vh * 0.35)));
        }
        function weekChipCount(h) {
            return Math.max(2, Math.floor((h - WEEK_DAYNUM_H - WEEK_MORE_H - 4) / WEEK_CHIP_ROW));
        }

        // トラックを weekBase を中心に作り直し、中央の週を表示位置にする。
        function buildWeekTrack(base) {
            weekBase = base;
            const h = weekStripHeight();
            const chips = weekChipCount(h);
            elWeekTrack.style.height = `${h}px`;
            elWeekTrack.innerHTML = '';
            for (let w = -WEEK_SPAN; w <= WEEK_SPAN; w += 1) {
                const startDate = addDays(base, w * 7);
                const pane = el('div', 'ac-weekpane');
                pane.dataset.start = startDate;
                for (let i = 0; i < 7; i += 1) pane.append(weekCell(addDays(startDate, i), chips));
                elWeekTrack.append(pane);
            }
            centerWeekTrack(WEEK_SPAN);
        }

        // 位置合わせ自体もスクロールなので、その間はスワイプ検出を止める。
        function centerWeekTrack(index) {
            weekCentering = true;
            const put = () => { elWeekTrack.scrollLeft = elWeekTrack.clientWidth * index; };
            put();
            setTimeout(put, 0);
            setTimeout(() => { put(); weekCentering = false; }, 140);
        }

        // 中身だけを描き直す(週は動かさない)。保存・削除のあとに使う。
        function refreshWeekCells() {
            if (!weekBase || elWeekNav.style.display === 'none') return;
            const keep = elWeekTrack.scrollLeft;
            const h = weekStripHeight();
            const chips = weekChipCount(h);
            elWeekTrack.style.height = `${h}px`;
            for (const pane of elWeekTrack.children) {
                const startDate = pane.dataset.start;
                pane.innerHTML = '';
                for (let i = 0; i < 7; i += 1) pane.append(weekCell(addDays(startDate, i), chips));
            }
            elWeekTrack.scrollLeft = keep;
        }

        function syncWeekLabel(date) {
            const d = date || state.selected;
            if (!d) return;
            elWeekLabel.textContent = `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日(${DOW_JP[dowOf(d)]})`;
        }

        function renderWeekStrip() {
            if (state.view === 'me') { elWeekNav.style.display = 'none'; return; }
            syncWeekLabel(state.selected);
            const want = mondayOf(state.selected);
            if (!weekBase) { buildWeekTrack(want); return; }
            // 選んだ日がいまのトラックの中にあれば、その週へ寄せるだけ
            const diff = Math.round((Date.parse(want) - Date.parse(weekBase)) / 86400000 / 7);
            if (Math.abs(diff) <= WEEK_SPAN) { refreshWeekCells(); centerWeekTrack(WEEK_SPAN + diff); }
            else buildWeekTrack(want);
        }

        // 週セルは月表示のセルより幅が狭いので、現場名をもう少し詰めて出す。
        // (CSSのellipsisだけだと1文字しか読めないことがある)
        function shortLabel(label) {
            const t = String(label || '');
            return t.length > 7 ? t.slice(0, 7) : t;
        }

        function weekCell(date, maxChips) {
            const d = dowOf(date);
            const list = (state.cache.schedules.get(date) || []);
            const hol = state.cache.holidays.get(date);
            const isSel = date === state.selected;
            const cell = el('div', 'ac-wcell'
                + (isSel ? ' ac-on' : '')
                + (date === todayJST() ? ' ac-today' : '')
                + (d === 6 ? ' ac-sat' : '') + (d === 0 ? ' ac-sun' : '')
                + (hol ? ' ac-holiday' : ''));
            cell.dataset.date = date;
            const head = el('div', 'ac-wnum');
            head.append(el('span', 'ac-wdow', DOW_JP[d]));
            head.append(el('span', null, Number(date.slice(8, 10))));
            const hc = state.cache.counts.get(date);
            if (hc && hc.total) head.append(el('span', 'ac-wcount', `${hc.total}`));
            cell.append(head);
            // 現場名は月表示と同じ色のチップで出す。「その日に何があるか」が
            // 見えることが目的なので、日付だけの帯にはしない。
            const shown = list.slice(0, maxChips);
            for (const x of shown) {
                // 週ストリップも月表示・日別と同じ色ルールにそろえる。
                // 下請け応援・下請け請負は専用色にし、狭いチップでも読み分けられるよう
                // 「応援 」「請負 」の2文字を頭に付ける(色だけに頼らない)。
                const mi = modeInfo(x);
                const c = modeColor(x);
                const chip = el('div', 'ac-wchip', (mi.short ? mi.short + ' ' : '') + shortLabel(x.label));
                chip.style.background = c;
                chip.title = x.label + (mi.short ? '（' + mi.label + '）' : '');
                cell.append(chip);
            }
            if (list.length > shown.length) {
                cell.append(el('div', 'ac-wmore', `+${list.length - shown.length}`));
            }
            cell.addEventListener('click', () => selectDate(date));
            return cell;
        }

        // 横スワイプで週が変わったら、その週を「表示中の週」にする。
        // 端(前後1週ぶん)まで来たらトラックを作り直して、いくらでも続けて動かせるようにする。
        let weekScrollTimer = null;
        elWeekTrack.addEventListener('scroll', () => {
            if (weekCentering) return;
            clearTimeout(weekScrollTimer);
            weekScrollTimer = setTimeout(() => {
                if (weekCentering) return;
                const paneW = elWeekTrack.clientWidth;
                if (!paneW) return;
                const idx = Math.round(elWeekTrack.scrollLeft / paneW);
                const pane = elWeekTrack.children[idx];
                if (!pane) return;
                state.weekStart = pane.dataset.start;
                ensureWeekData(state.weekStart);
                if (idx <= 1 || idx >= WEEK_PANES - 2) {
                    ensureWeekData(state.weekStart).then(() => buildWeekTrack(state.weekStart));
                }
            }, 140);
        });

        // ‹ › は1週間ぶん確実に動かす。スワイプが効きにくい場面の逃げ道。
        function shiftWeek(delta) {
            const paneW = elWeekTrack.clientWidth;
            if (!paneW || !weekBase) return;
            const idx = Math.round(elWeekTrack.scrollLeft / paneW) + delta;
            if (idx < 0 || idx >= WEEK_PANES) {
                const target = addDays(state.weekStart || mondayOf(state.selected), delta * 7);
                state.weekStart = target;
                ensureWeekData(target).then(() => buildWeekTrack(target));
                return;
            }
            const pane = elWeekTrack.children[idx];
            state.weekStart = pane.dataset.start;
            centerWeekTrack(idx);
            ensureWeekData(state.weekStart);
        }

        // 表示しようとしている週(前後2週ぶんを含む)のデータが手元に無ければ取りに行く。
        async function ensureWeekData(weekStart) {
            const from = addDays(weekStart, -Math.floor(WEEK_PANES / 2) * 7);
            const to = addDays(weekStart, Math.floor(WEEK_PANES / 2) * 7 + 6);
            let missing = false;
            for (let d = from; d <= to; d = addDays(d, 1)) {
                if (!state.cache.loaded.has(d)) { missing = true; break; }
            }
            if (!missing) return;
            try {
                const data = await readRpc('assignment_get_range', {
                    p_employee_code: me, p_from: from, p_to: to,
                });
                mergeRange(data, from, to);
            } catch (e) { fail(e); }
        }

        // 取得した期間を日付ごとのキャッシュへ入れる。
        // 月表示・週ストリップの両方がここだけを見るようにして、
        // 「月表示には出るが週ストリップには出ない」というズレを作らない。
        // 2026-10-28 現場から「追加した配置が翌日にもコピーされている」「追加してから数時間後に
        // 開くと追加前に戻っている」「同じ配置が二つある」との報告。原因の1つがここ:
        // 以前は「追加・更新」しかせず、サーバー側で削除・日付移動された予定が手元のキャッシュに
        // 残り続けた(移動なら元の日と新しい日の両方に出る=コピーされたように見える)。
        // サーバーはこの期間の予定を全件返す(LIMIT無し)ので、取得した期間は
        // サーバーの答えそのもので置き換える。
        function mergeRange(data, from, to) {
            const f = from || data.date_from;
            const t = to || data.date_to;
            const inRange = (d) => !!(f && t && d >= f && d <= t);
            if (f && t) {
                const bySchedDate = new Map();
                for (const x of (data.schedules || [])) {
                    if (!bySchedDate.has(x.date)) bySchedDate.set(x.date, []);
                    bySchedDate.get(x.date).push(x);
                }
                const hcDates = new Set((data.headcounts || []).map((h) => h.date));
                for (let d = f; d <= t; d = addDays(d, 1)) {
                    state.cache.schedules.set(d, bySchedDate.get(d) || []);
                    if (!hcDates.has(d)) state.cache.counts.delete(d);
                    state.cache.loaded.add(d);
                }
            }
            // 期間の外へ返ってきた分(通常は無い)だけ、従来どおり id で足し込む。
            for (const x of (data.schedules || [])) {
                if (inRange(x.date)) continue;
                if (!state.cache.schedules.has(x.date)) state.cache.schedules.set(x.date, []);
                const arr = state.cache.schedules.get(x.date);
                const i = arr.findIndex((y) => y.id === x.id);
                if (i >= 0) arr[i] = x; else arr.push(x);
            }
            for (const h of (data.holidays || [])) state.cache.holidays.set(h.date, h.name);
            for (const h of (data.headcounts || [])) state.cache.counts.set(h.date, h);
        }

        // 月グリッドが画面外へ出たら週ストリップを出す(同じカレンダーが縮んで残るイメージ)。
        // 出したり消したりが細かく起きないよう、境界に少し幅を持たせている。
        // 画面幅ごとのレイアウト。ビューポートではなく「このモジュールが実際に
        // 使える幅」で決める(社員ポータルへ埋め込んでも、単体URLでも同じ判定になる)。
        //   phone 〜767px / tab 768px〜 / wide はPC(マウス操作)かつ幅が足りるとき
        // 2026-10-26 Shota指摘「パソコンによっては画面いっぱいにならない」:
        // 社員ポータルへ埋め込むと左ナビ(236px)+余白(64px)ぶん root.clientWidth が
        // ビューポートより狭くなる。最初しきい値を1200→1000pxへ下げたが、まだ別PCで
        // 直らなかった(1280px幅ノートPC等は1280-300=980pxで1000pxにも届かない)。
        // 幅のしきい値をさらに下げるだけでは、同じ幅になりうるタブレット横向き等
        // タッチ端末まで誤って2カラムにしてしまう。幅だけでは「本当にPCか」を
        // 区別できないため、マウス操作可能(hover:hover and pointer:fine、タッチ
        // 端末では真にならない)かどうかも見て、PCと判定できたときだけ
        // しきい値を大きく下げる(タッチ端末は従来どおり1200pxのまま)。
        function isDesktopPointer() {
            return typeof window.matchMedia === 'function'
                && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
        }
        function layoutMode() {
            const w = root.clientWidth || window.innerWidth || 375;
            if (w < 768) return 'phone';
            const wideThreshold = isDesktopPointer() ? 700 : 1200;
            return w >= wideThreshold ? 'wide' : 'tab';
        }
        function syncLayoutMode() {
            const m = layoutMode();
            if (root.dataset.layout === m) return false;
            root.dataset.layout = m;
            return true;
        }
        function isWide() { return root.dataset.layout === 'wide'; }

        // 週表示は出し入れしない。スマホ/タブレットでは最初から常に出しておく。
        // 「スクロールし始めてから別のパネルを出す」方式は、出た瞬間に高さが変わって
        // 一覧がカクつく・一瞬消える、という指摘の原因そのものだった(2026-09-05)。
        let lastStripState = null;
        function syncWeekStripVisibility() {
            const want = !(state.view === 'me' || isWide());
            const shown = elWeekNav.style.display !== 'none';
            const monthOpen = state.mobileMode === 'month';
            // スクロールのたびに同じ値を書き込むと、そのつどレイアウトが走って
            // 上部が数pxぶれる原因になる。変わったときだけ書く(2026-09-04)。
            const key = String(want) + '/' + String(monthOpen);
            if (key === lastStripState && want === shown) return;
            lastStripState = key;
            // 月間カレンダーを開いているあいだは7日の帯を畳み、
            // 「一覧へ戻る」ボタンだけ残す(戻る手段を必ず画面に残す)。
            elWeekRow.style.display = monthOpen ? 'none' : '';
            elWeekBack.textContent = monthOpen ? '▲ 一覧へ' : '▼ 月表示';
            elWeekBack.setAttribute('aria-label',
                monthOpen ? '配置一覧へ戻る' : '月間カレンダーを開く');
            elWeekLabel.style.display = monthOpen ? 'none' : '';
            if (want !== shown) {
                elWeekNav.style.display = want ? '' : 'none';
                if (want) {
                    state.weekStart = mondayOf(state.selected);
                    renderWeekStrip();
                    ensureWeekData(state.weekStart);
                }
            }
            syncHeaderHeight();
        }

        // 日付バーやカレンダーから日を選んだときの共通処理。
        // 月をまたいだ場合は月データも読み直す(操作としては日付が連続して見える)。
        function selectDate(date) {
            if (!isWide() && state.view !== 'me') {
                // 月全体表示から押したときは、その日を含む週間+日別表示へ入る。
                if (state.mobileMode === 'month') { enterDayMode(date); return; }
                // すでに日別表示なら、作り直さずその日の区画へ送る。
                if (timelineEl()) { goToDaySection(date, true); return; }
            }
            const monthChanged = Number(date.slice(0, 4)) !== state.year || Number(date.slice(5, 7)) !== state.month;
            state.selected = date;
            state.year = Number(date.slice(0, 4));
            state.month = Number(date.slice(5, 7));
            state.weekStart = mondayOf(date);
            const jobs = monthChanged ? [loadMonth(), loadDay()] : [loadDay()];
            Promise.all(jobs).then(() => {
                render();
                scrollToDayPanel();
                syncWeekStripVisibility();
                if (elWeekNav.style.display !== 'none') renderWeekStrip();
            });
        }

        // -----------------------------------------------------------
        // データ取得
        // -----------------------------------------------------------
        // 読み取り専用のRPCだけ、失敗しても1回だけ静かに取り直す。
        // 書き込みは二重登録になるので、ここを通してはいけない。
        async function readRpc(name, params) {
            try {
                return await rpc(name, params);
            } catch (e) {
                await new Promise((r) => { setTimeout(r, 500); });
                return rpc(name, params);
            }
        }

        // 2026-10-29 現場から「色ごと(種別ごと)に自動でまとまって表示されてほしい。現場関係(仕事・常傭・
        // 応援…)はひとかたまりに、事務や営業は上に固めてほしい」との要望。
        // 上から ①メモ(従来どおり常に先頭。メモの画面にも「常に先頭に出ます」と書いてある)
        //   → ②事務・営業 → ③現場系(仕事・常傭・運搬・応援…) → ④それ以外(会議・休み等)。
        // 同じ種別の中は、サーバーから来た順(=手で並べた↑↓の順)をそのまま保つ(sort は安定)。
        // 取得した直後に1か所で並べ替えるので、月表示・週ストリップ・日別一覧が同じ順になる。
        const FIELD_GROUPS = ['craft', 'haul', 'doba'];
        function scheduleGroupRank(s) {
            if (s.is_memo) return -1;
            const c = (state.categories || []).find((x) => x.id === s.category_id) || {};
            const name = String(s.category_name || c.name || '');
            if (c.headcount_group === 'office' || c.headcount_group === 'sales'
                || c.code === 'toko' || /事務|営業/.test(name)) return 0;
            if (FIELD_GROUPS.includes(c.headcount_group)) return 1;
            return 2;
        }
        function scheduleCategoryOrder(s) {
            const c = (state.categories || []).find((x) => x.id === s.category_id);
            return c && c.sort_order != null ? Number(c.sort_order) : 9999;
        }
        function orderSchedules(list) {
            if (!Array.isArray(list) || list.length < 2) return list;
            if (!(state.categories || []).length) return list;
            const key = new Map(list.map((s) => [s, [scheduleGroupRank(s), scheduleCategoryOrder(s)]]));
            list.sort((a, b) => {
                if (a.date !== b.date) return a.date < b.date ? -1 : 1;
                const ka = key.get(a); const kb = key.get(b);
                return (ka[0] - kb[0]) || (ka[1] - kb[1]);
            });
            return list;
        }

        async function loadMonth() {
            try {
                state.month_data = await readRpc('assignment_get_month', {
                    p_employee_code: me, p_year: state.year, p_month: state.month,
                });
                state.isAdmin = !!state.month_data.is_admin;
                // 月データを取得できた時点で認証済み社員であることが確定しているため編集可。
                state.canEdit = true;
                state.categories = state.month_data.categories || [];
                orderSchedules(state.month_data.schedules);
                state.monthLoaded = `${state.year}-${state.month}`;
                // 月表示は月曜始まりの6週間ぶんを返す(前月末・翌月初を含む)。
                mergeRange(state.month_data);
                state.offline = false;
            } catch (e) { state.offline = true; fail(e); }
        }
        async function loadDay() {
            // 取得を始めた時点の日付を覚えておく。応答を待つあいだに利用者が別の日を選ぶと、
            // 応答時点の state.selected は別の日になっている。その値で保存すると、
            // 前に選んでいた日のデータが「いま選んだ日」の枠へ入り、日付の見出しは9/5なのに
            // 中身は9/1、という表示になる(2026-10-03 Shota指摘「携帯とパソコンで配置が違う」の原因)。
            const date = state.selected;
            try {
                const dayData = await readRpc('assignment_get_day', { p_employee_code: me, p_date: date });
                orderSchedules(dayData && dayData.schedules);
                let issues = null; let conf = null;
                let extraFailed = false;
                if (state.canEdit) {
                    // 警告・確認状況の取得に失敗しても、日別の配置そのものは表示する(従来の動き)。
                    try {
                        [issues, conf] = await Promise.all([
                            readRpc('assignment_validate_day', { p_employee_code: me, p_date: date }),
                            readRpc('assignment_get_confirmation_status', { p_employee_code: me, p_date: date }),
                        ]);
                    } catch (e) { extraFailed = true; fail(e); }
                }
                // 連続タイムラインは日付ごとのキャッシュから描くので、取得した日付の枠へ入れる。
                state.days.set(date, { day: dayData, issues, confirmation: conf, full: !extraFailed, at: Date.now() });
                // 画面の「いまの日」の状態は、まだその日を選んでいるときだけ更新する。
                if (state.selected === date) {
                    state.day_data = dayData;
                    if (state.canEdit && !extraFailed) { state.issues = issues; state.confirmation = conf; }
                }
            } catch (e) { fail(e); }
        }
        async function loadMine() {
            const from = addDays(todayJST(), -3);
            const to = addDays(todayJST(), 30);
            try {
                state.mine = await readRpc('assignment_get_my_schedule', {
                    p_employee_code: me, p_date_from: from, p_date_to: to,
                });
                state.offline = false;
                // 現場は電波が悪いことがある。最後に取得できた自分の予定は端末へ残し、
                // 圏外でも「明日どこへ行くか」だけは必ず見られるようにする。
                try { store.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), rows: state.mine })); } catch (_) { /* 容量超過は無視 */ }
            } catch (e) {
                try {
                    const cached = JSON.parse(store.getItem(CACHE_KEY) || 'null');
                    if (cached && Array.isArray(cached.rows)) { state.mine = cached.rows; state.offline = true; return; }
                } catch (_) { /* 壊れたキャッシュは無視 */ }
                fail(e);
            }
        }
        async function loadEmployees() {
            if (state.employees.length) return;
            try { state.employees = await rpc('list_employees_for_selector', { p_employee_code: me }); }
            catch (e) { fail(e); }
        }

        // -----------------------------------------------------------
        // 月グリッド
        // -----------------------------------------------------------
        function buildMonthCells() {
            const first = new Date(state.year, state.month - 1, 1);
            // 月曜始まり(LifeBearと同じ)。getDay()は日曜=0なので月曜起点へずらす。
            const lead = (first.getDay() + 6) % 7;
            const start = new Date(first);
            start.setDate(first.getDate() - lead);
            const cells = [];
            for (let i = 0; i < 42; i += 1) {
                const d = new Date(start);
                d.setDate(start.getDate() + i);
                cells.push(ymd(d));
            }
            // 6週目が完全に翌月なら描画しない(縦の無駄を削る)
            const lastWeek = cells.slice(35);
            if (lastWeek.every((s) => Number(s.slice(5, 7)) !== state.month)) return cells.slice(0, 35);
            return cells;
        }

        // 1日セルの高さと、そこへ入る予定件数を決める。
        //
        // 以前は「画面の高さ×0.70 ÷ 週数」で計算していたが、これだと
        // グリッドより上にあるもの(開発用シェルのバナー、ログイン中の表示、
        // アプリのヘッダー、曜日行)の高さを無視するため、実機のSafariのように
        // 表示領域が狭い環境では1日あたり4件程度しか出せなかった。
        //
        // 実際に使える高さは「画面の高さ − グリッドの開始位置」で決まるので、
        // 描画済みのグリッドの位置を実測して割り当てる。
        // LifeBearと同じく、既定では月表示に画面をいっぱい使い、
        // 日別詳細はその下に置く(日をタップすると自動でそこへスクロールする)。
        // チップ1行ぶんの高さ。CSS側の .ac-chip の高さと必ず対で変える。
        // PCは横幅に余裕があるぶん文字を大きくするので、行も高くなる。
        const CHIP_ROW = 13;      // チップ12px + 上マージン1px
        const DAYNUM_H = 14;
        const CHIP_ROW_WIDE = 21; // チップ19px + 上マージン2px
        const DAYNUM_H_WIDE = 22;
        function computeLayout(weeks, gridTop) {
            // 画面の高さではなく「スクロール領域の高さ」を基準にする。
            // 上部が固定になったぶん、月表示に使える高さはここで決まる。
            const wide = isWide();
            const row = wide ? CHIP_ROW_WIDE : CHIP_ROW;
            const num = wide ? DAYNUM_H_WIDE : DAYNUM_H;
            // PCは月カレンダーが左カラムを丸ごと使えるので、そちらの高さを基準にする。
            const colEl = wide ? elBody.querySelector('.ac-monthwrap') : null;
            // 週表示が出ている間はスクロール領域がそのぶん狭い。その狭い高さで
            // 1日セルを計算し直すと、次の再描画で月グリッドが週表示ぶん縮み、
            // 下の配置一覧が同じだけ跳ね上がる(2026-09-04 実機指摘)。
            // 月グリッドの寸法は「週表示が無いときの高さ」で固定し、出し入れで動かさない。
            const stripH = (!wide && elWeekNav.style.display !== 'none')
                ? Math.round(elWeekNav.getBoundingClientRect().height) : 0;
            const h = (colEl && colEl.clientHeight)
                || (elBody.clientHeight ? elBody.clientHeight + stripH : 0)
                || (window.innerHeight ? window.innerHeight / zoomFactor() : 0) || 800;
            const available = Math.max(240, h - (gridTop || 0));
            const cell = Math.max(wide ? 96 : 72, Math.min(wide ? 220 : 170, Math.floor(available / weeks)));
            const chips = Math.max(3, Math.floor((cell - num) / row));
            // 週ごとに高さを変えるための下限・上限。予定の無い週は詰め、忙しい週は伸ばす。
            // 上限を置くのは、1日だけ極端に多い週で他の週が画面外へ押し出されないようにするため。
            return {
                cell, chips, row, num, available,
                min: wide ? 76 : 56,
                max: wide ? 300 : 260,
            };
        }

        // グリッドを描いたあとに実際の開始位置を測り、想定とずれていたら1度だけ組み直す。
        // (初回描画時点ではグリッドがまだDOMに無く、開始位置が分からないため)
        let lastGridTop = null;
        function reflowMonthIfNeeded() {
            const grid = elBody.querySelector('.ac-grid');
            if (!grid) return;
            // スクロール領域の先頭からグリッドまでの距離(曜日行のぶん)
            const top = Math.round(grid.getBoundingClientRect().top - elBody.getBoundingClientRect().top);
            if (lastGridTop !== null && Math.abs(top - lastGridTop) < 4) return;
            lastGridTop = top;
            render();
        }

        // 月表示の行の高さ。**全週そろえる**。高さはその月の中身から決める。
        //
        // ここは3回作り直している。実機で使った結果、前の2つはどちらも駄目だった。
        //   1回目「週ごとに高さを変える」  → 予定の多い週が伸び、他の週が画面外へ出て月が読めない
        //   2回目「いちばん忙しい日に全週を合わせる」
        //        → 18件の日が1つあるだけで全週が252pxになり、予定1件の週まで同じ高さの
        //          白い箱になった。月ぜんぶが1.5画面ぶんに伸び、スクロールしても白ばかり
        //          見える(2026年9月の実データで確認)。
        //
        // 3回目の考え方: **基準は「月ぜんぶが1画面に収まる高さ」**。画面は余さず使い、
        // 下に白を残さない。そのうえで「その月のふつうの日(中央値)」が入りきらないときだけ
        // 少し伸ばす。伸ばしてよいのは1画面の1.4倍まで。
        // これで「1日だけ極端に多い日」に月ぜんぶが引きずられなくなる。
        // 入りきらない日は「+N」を出し、その日をタップすれば下の一覧で全部見られる。
        function weekHeights(cells, byDate, holidays, layout) {
            const weeks = Math.ceil(cells.length / 7);
            // その月の日を全部数える(0件の日も含める)。予定のある日だけで中央値を取ると、
            // 月の後半しか稼働していない月(2026年8月は24日以降だけ実データがある)で
            // 行が伸び、空の週4つが画面を占めて肝心の週が画面外へ出た。
            // 「半分以上の日が入りきらないときだけ伸ばす」という基準にする。
            const counts = [];
            for (const date of cells) {
                if (!date) continue;
                if (Number(date.slice(5, 7)) !== state.month) continue;
                counts.push((byDate.get(date) || []).length + (holidays.has(date) ? 1 : 0));
            }
            counts.sort((a, b) => a - b);
            const typical = counts.length ? counts[Math.floor((counts.length - 1) / 2)] : 0;
            // 画面にちょうど収まる高さ。ここが基準で、下限でもある。
            const fit = Math.floor(layout.available / weeks);
            // ふつうの日が切れない高さ。
            const want = layout.num + (typical * layout.row) + 4;
            // 伸ばしてよい上限。スクロールは1画面の4割ぶんで終わる。
            const grown = Math.floor((layout.available * 1.4) / weeks);
            const h = Math.max(layout.min,
                Math.min(layout.max, Math.max(fit, Math.min(want, grown))));
            return new Array(weeks).fill(h);
        }

        function renderMonth(container) {
            const data = state.month_data || { schedules: [], holidays: [] };
            const byDate = new Map();
            for (const s of data.schedules) {
                if (!byDate.has(s.date)) byDate.set(s.date, []);
                byDate.get(s.date).push(s);
            }
            const holidays = new Map((data.holidays || []).map((h) => [h.date, h.name]));
            // 人数はクライアントで足し算しない。予定の人数を単純に合計すると、
            // 二重配置された社員が2人と数えられ、休み・会議の人まで現場人数に混ざる。
            const headcounts = new Map((data.headcounts || []).map((h) => [h.date, h]));

            // 曜日行と月グリッドを1つの入れ物に入れる。
            // 直接 container へ並べると、曜日行の sticky が月グリッドを抜けたあとも
            // 効き続けて、その下の日別詳細の操作バーへ覆いかぶさってしまう。
            const monthWrap = el('div', 'ac-monthwrap');
            const dow = el('div', 'ac-dow');
            for (const w of WEEK_LABELS) dow.append(el('div', null, w));
            monthWrap.append(dow);
            container.append(monthWrap);

            const cells = buildMonthCells();
            const layout = computeLayout(cells.length / 7, lastGridTop);
            // ユーザーがメニューで表示件数を明示指定した場合はそちらを優先する
            const chipLimit = state.maxChipsOverride || layout.chips;
            // 週ごとの高さ。件数の指定があるときは、その件数で全週そろえる。
            const rowH = state.maxChipsOverride
                ? new Array(Math.ceil(cells.length / 7)).fill(layout.num + chipLimit * layout.row + 4)
                : weekHeights(cells, byDate, holidays, layout);
            const limitOfWeek = (w) => (state.maxChipsOverride
                ? chipLimit
                : Math.max(2, Math.floor((rowH[w] - layout.num) / layout.row)));

            const grid = el('div', 'ac-grid');
            if (monthSlide) {
                grid.classList.add(monthSlide > 0 ? 'ac-slidenext' : 'ac-slideprev');
                monthSlide = 0;
            }
            grid.style.gridTemplateRows = rowH.map((h) => `${h}px`).join(' ');
            attachSwipe(grid);
            const t = todayJST();
            for (let ci = 0; ci < cells.length; ci += 1) {
                const date = cells[ci];
                const weekIdx = Math.floor(ci / 7);
                const inMonth = Number(date.slice(5, 7)) === state.month;
                const d = dowOf(date);
                const hol = holidays.get(date);
                const cell = el('div', 'ac-cell'
                    + (inMonth ? '' : ' ac-other')
                    + (date === t ? ' ac-today' : '')
                    + (date === state.selected ? ' ac-sel' : '')
                    + (d === 6 ? ' ac-sat' : '') + (d === 0 ? ' ac-sun' : '')
                    + (hol ? ' ac-holiday' : ''));
                cell.dataset.date = date;

                const list = byDate.get(date) || [];
                const hc = headcounts.get(date);

                const head = el('div', 'ac-daynum');
                head.append(el('span', null, Number(date.slice(8, 10))));
                // 六曜。葬儀・通夜の日程で「友引かどうか」をカレンダー上で即座に見るために常時表示する。
                const roku = rokuyouOf(date);
                if (roku) {
                    const rk = el('span', 'ac-rokuyou' + (roku === '友引' ? ' ac-tomobiki' : ''), ROKUYOU_SHORT[roku] || roku);
                    rk.title = roku;
                    head.append(rk);
                }
                // その日に現場へ出ている実人数。LifeBearには無いが、配置判断で毎回必要になる。
                if (hc && hc.total) head.append(el('span', 'ac-headcount', `${hc.total}人`));
                cell.append(head);

                // 祝日名は日付行の余白へ押し込むと、人数バッジと取り合って消える。
                // LifeBearと同じく、チップとして予定の先頭に並べる。
                if (hol) cell.append(el('div', 'ac-chip ac-holchip', hol));

                const weekLimit = limitOfWeek(weekIdx);
                const base = hol ? Math.max(2, weekLimit - 1) : weekLimit;
                const limit = state.showNames ? Math.max(2, Math.floor(base / 2)) : base;
                list.slice(0, limit).forEach((s) => {
                    const mi = modeInfo(s);
                    const chipColor = modeColor(s);
                    const chip = el('div', 'ac-chip'
                        + (isLightColor(chipColor) ? ' ac-light' : '')
                        + (mi.cls ? ' ac-subcchip ' + mi.cls : '')
                        + (s.status === 'confirmed' ? '' : ' ac-draft'),
                        (mi.short ? mi.short + ' ' : '') + s.label);
                    chip.style.background = chipColor;
                    chip.title = `${s.label} (${s.member_count}名)`;
                    cell.append(chip);
                    if (state.showNames && s.member_names) cell.append(el('div', 'ac-chipnames', s.member_names));
                });
                // 「+N」はチップ1件分の行を消費せず、セル右下へ重ねて表示する
                // (LifeBearと同じ5件表示のままでも、こちらは1件多く現場名を出せる)。
                if (list.length > limit) {
                    cell.append(el('div', 'ac-more', `+${list.length - limit}`));
                    cell.classList.add('ac-has-more');   // 最後のチップの右端をバッジぶん空ける
                }

                cell.addEventListener('click', () => selectDate(date));
                grid.append(cell);
            }
            monthWrap.append(grid);
        }

        // -----------------------------------------------------------
        // 日別詳細
        // -----------------------------------------------------------
        // ---------------------------------------------------------------
        // 日別配置の連続タイムライン(スマホ/タブレット)
        //
        // 以前は「その日1日ぶんだけを描き、最下部で翌日へ切り替える」方式だった。
        // 実機では切り替えのたびに画面が作り直され、前日へ自然に戻れず、
        // 週表示の出し入れでカクついた(2026-09-05 実機指摘)。
        //
        // そこで、日ごとの区画を縦に並べた1本のタイムラインにした。
        // 普通に下へスクロールすれば翌日、上へスクロールすれば前日へ続く。
        // 画面の切り替えは起きない。前後は近づいたときだけ足す(必要なぶんだけ読む)。
        // ---------------------------------------------------------------
        // 最初は選んだ日だけを描き、前後は描いたあとに TL_STEP 日ずつ足していく。
        // 2026-10-28 現場(桑原さん)から「縦スクロールに止まりが欲しく、横移動によって日付を
        // 変えたい」との要望。日を縦につないで読み足していく作りが、かくつき・急な日付ずれ・
        // 「翌日にもコピーされた」ように見える誤解の元だったため、スマホ/タブレットの日別表示は
        // 「1日ぶんだけ」を出し、前後の日へは横スワイプ(または下の前日・翌日ボタン)で動く。
        // PCは月と日別を左右2カラムで出す別の作りのため、この定数の影響を受けない。
        // false に戻せば従来の連続スクロールに戻る(区画を足す処理は残してある)。
        const TL_SINGLE_DAY = true;
        const TL_STEP = 3;        // 一度に足す日数
        const TL_MAX_DAYS = 45;   // DOMが無限に伸びないための上限
        const TL_EDGE = 800;      // 下端まで何pxに近づいたら足すか
        // 上へ足す距離は短くする。日別表示には月グリッドが無く先頭がすぐ来るため、
        // 下と同じ800pxにすると上限までひたすら前の日を読み続けてしまう。
        const TL_EDGE_UP = 300;

        function timelineEl() { return elBody.querySelector('.ac-timeline'); }

        // 2026-09-21 実機録画で判明: 指で動かしている最中・慣性で流れている最中に、
        // 通信が返ってきた区画の差し替え(警告帯が後から出て高さが変わる)や前の日の追加が入ると、
        // iOS Safari は慣性を止め、表示位置もずれる(「かくつく」「下へ動かしても戻る」)。
        // 高さや scrollTop を動かす描き直しは、スクロールが落ち着いてから行う。
        const SCROLL_IDLE_MS = 160;
        let scrollActive = false;
        let touchDown = false;
        let scrollIdleTimer = null;
        let lastUserTouchAt = 0;
        // 保存系(配置の登録・メモ)の二重送信防止。保存中は次の保存を受け付けない。
        let writeBusy = false;
        function markScrollActive() {
            scrollActive = true;
            clearTimeout(scrollIdleTimer);
            if (!touchDown) scrollIdleTimer = setTimeout(() => { scrollActive = false; }, SCROLL_IDLE_MS);
        }
        // 2026-10-26 実機録画をフレーム単位で解析して判明: 減速の終盤(まだ動いている、
        // 125msごとに-59px→-39px→-27pxと滑らかに減速中)の途中で scrollActive が false に
        // なり、そこで区画の差し替えが走って同じ分だけ逆向きに戻るのを確認した(+27px→+25px、
        // 直前のフレームとほぼ同じ大きさで逆転)。scrollActive は「最後の scroll イベントから
        // 160ms経ったか」だけを見ており、iOS は減速の終盤ほど scroll イベントの間隔が開くことが
        // あるため、本当はまだ動いている間に「止まった」と誤判定していた。scrollTop の値そのものが
        // 連続2回の確認で動いていないことも合わせて見ることで、本当に止まるまで待つ。
        function scrollIdle(maxWaitMs) {
            const limit = Date.now() + (maxWaitMs || 2500);
            let lastTop = null;
            return new Promise((resolve) => {
                const tick = () => {
                    const top = elBody.scrollTop;
                    const positionStable = lastTop !== null && Math.abs(top - lastTop) < 1;
                    lastTop = top;
                    if ((!scrollActive && positionStable) || Date.now() > limit) resolve();
                    else setTimeout(tick, 60);
                };
                tick();
            });
        }

        // その日のデータを取ってキャッシュへ入れる。既にあれば何もしない。
        async function loadDayData(date, force) {
            if (!force && state.days.has(date)) return state.days.get(date);
            try {
                const day = await readRpc('assignment_get_day', { p_employee_code: me, p_date: date });
                orderSchedules(day && day.schedules);
                const rec ={ day, issues: null, confirmation: null, full: !state.canEdit, at: Date.now() };
                state.days.set(date, rec);
                state.offline = false;
                return rec;
            } catch (e) { fail(e); return null; }
        }

        // 警告・確認状況は「いま見ている日」だけ取りに行く。全区画ぶん先に取ると
        // 1日3本×十数日ぶんの問い合わせになり、実際に検証環境が応答しきれなかった。
        async function loadDayDetail(date) {
            const rec = state.days.get(date);
            if (!rec || rec.full || !state.canEdit) return;
            rec.full = true;
            try {
                const [issues, confirmation] = await Promise.all([
                    readRpc('assignment_validate_day', { p_employee_code: me, p_date: date }),
                    readRpc('assignment_get_confirmation_status', { p_employee_code: me, p_date: date }),
                ]);
                rec.issues = issues;
                rec.confirmation = confirmation;
            } catch (e) { rec.full = false; return; }
            if (state.selected === date) focusDate(date);
            // スクロール中に区画を差し替えると高さが変わって表示位置がずれる。落ち着いてから描き直す。
            await scrollIdle();
            // その区画だけ描き直す。増えた高さぶんスクロールを送り、見ている位置を保つ。
            const tl = timelineEl();
            const old = tl && tl.querySelector(`.ac-daysec[data-date="${date}"]`);
            if (!old) return;
            const oldRect = old.getBoundingClientRect();
            const scrollBefore = elBody.scrollTop;
            // 見ている位置より上の区画が伸び縮みしたときだけ、そのぶん位置を送る。
            // (区画自身の上端は動かないので、以前の「上端の差」では常に0で補正になっていなかった)
            const aboveView = oldRect.bottom <= elBody.getBoundingClientRect().top;
            const fresh = buildDaySection(date);
            old.replaceWith(fresh);
            const delta = aboveView ? fresh.getBoundingClientRect().height - oldRect.height : 0;
            if (delta) elBody.scrollTop = scrollBefore + delta;
            focusDate(state.selected);
        }

        // 既存の各種操作(配置追加・編集・職長・確認・役割変更…)は
        // state.selected / state.day_data を見て動く。区画を触ったときに
        // まずここで「現在の日」をその区画の日付へ合わせる。通信も再描画もしない。
        function focusDate(date) {
            const rec = state.days.get(date);
            state.selected = date;
            state.day_data = rec ? rec.day : null;
            state.issues = rec ? rec.issues : null;
            state.confirmation = rec ? rec.confirmation : null;
        }

        function buildDaySection(date) {
            const sec = el('div', 'ac-daysec');
            sec.dataset.date = date;
            // 区画内のどこを押しても、まずその日を「現在の日」にしてから既存処理へ渡す。
            // capture段階なので、中のボタンの処理より必ず先に走る。
            sec.addEventListener('click', () => focusDate(date), true);
            const keep = [state.selected, state.day_data, state.issues, state.confirmation];
            focusDate(date);
            renderDay(sec);
            [state.selected, state.day_data, state.issues, state.confirmation] = keep;
            // 1日ぶんだけの表示では、日の最後に「前の日 / 次の日」を置く(縦スクロールの止まり)。
            // 横スワイプでも動けるが、できない人・気づかない人のために押せる形でも出す。
            if (TL_SINGLE_DAY) sec.append(buildDayNav(date));
            return sec;
        }

        function renderTimeline(container) {
            if (!state.tl.from || !state.tl.to) { renderDay(container); return; }
            const tl = el('div', 'ac-timeline');
            const cur = state.selected;
            for (let d = state.tl.from; d <= state.tl.to; d = addDays(d, 1)) {
                tl.append(buildDaySection(d));
            }
            container.append(tl);
            focusDate(cur);
        }

        // いま画面の上部に来ている区画の日付。スクロール位置から決める。
        // 画面上端ちょうどで判定すると、区画の境目を1px またぐたびに
        // 9/3 → 9/4 → 9/3 と行き来して落ち着かない(2026-09-04 実機指摘)。
        // 画面の少し下(1/4あたり)に判定線を置き、そこを覆っている区画を「見ている日」とする。
        // 次の日がその線まで十分に入って初めて切り替わるので、境目で往復しない。
        const VIEW_PROBE_RATIO = 0.25;
        function viewedDate() {
            const tl = timelineEl();
            if (!tl) return null;
            const r = elBody.getBoundingClientRect();
            const probe = r.top + r.height * VIEW_PROBE_RATIO;
            let last = null;
            for (const sec of tl.children) {
                const b = sec.getBoundingClientRect();
                last = sec.dataset.date;
                if (b.top <= probe && b.bottom > probe) return sec.dataset.date;
                // 判定線より下にしか区画が無い(先頭付近)ときは、その先頭を見ているとみなす
                if (b.top > probe) return sec.dataset.date;
            }
            return last;
        }

        // 閲覧中の日が変わったときの同期。全体の再描画はしない
        // (スクロール中に月グリッドを作り直すとカクつくため)。
        let monthSyncTimer = null;
        function syncViewedDate(date) {
            if (!date || date === state.selected) return;
            applyViewedDate(date);
        }
        function applyViewedDate(date) {
            focusDate(date);
            loadDayDetail(date);
            state.weekStart = mondayOf(date);
            // 週表示: 選択の印だけ動かし、週が変わったときだけ週を送る
            markWeekSelection(date);
            // 月グリッド: 選択の印だけ動かす。月が変わったら少し落ち着いてから読み直す。
            markMonthSelection(date);
            const y = Number(date.slice(0, 4));
            const m = Number(date.slice(5, 7));
            const monthChanged = (y !== state.year || m !== state.month);
            // 年月はヘッダーを描く前に入れる(後だと1手遅れて前の月が残る)
            state.year = y; state.month = m;
            // ヘッダーを毎回作り直すとスクロール中に余計なレイアウトが走る。
            // 表示が変わる(月が変わった)ときだけ描き直す。
            if (monthChanged) renderHeader();
            if (monthChanged) {
                clearTimeout(monthSyncTimer);
                monthSyncTimer = setTimeout(() => {
                    loadMonth().then(() => { refreshMonthGrid(); renderWeekStrip(); });
                }, 350);
            }
        }

        function markWeekSelection(date) {
            syncWeekLabel(date);
            elWeekTrack.querySelectorAll('.ac-wcell').forEach((c) => {
                c.classList.toggle('ac-on', c.dataset.date === date);
            });
            // いま出ている7日から外れたら、その日の週へ寄せる。
            // トラックは前後4週ぶんを持っているので「どこかのペインに在る」だけでは足りず、
            // 実際に表示中のペインを見て判断する(見ている日が9/7に入ったのに
            // 上部が8/31〜9/6のまま、という状態を作らない)。
            focusWeekPane(date);
        }

        // 表示中のペインを date の週に合わせる。縦のスクロール位置には触れない。
        function focusWeekPane(date) {
            const want = mondayOf(date);
            if (!weekBase) { buildWeekTrack(want); return; }
            const paneW = elWeekTrack.clientWidth;
            const diff = Math.round((Date.parse(want) - Date.parse(weekBase)) / 86400000 / 7);
            if (Math.abs(diff) > WEEK_SPAN) {
                state.weekStart = want;
                ensureWeekData(want).then(() => buildWeekTrack(want));
                return;
            }
            state.weekStart = want;
            const idx = WEEK_SPAN + diff;
            if (paneW && Math.round(elWeekTrack.scrollLeft / paneW) !== idx) centerWeekTrack(idx);
            // 端まで来たら、その週を中心に作り直して先へ進めるようにする
            if (idx <= 1 || idx >= WEEK_PANES - 2) {
                ensureWeekData(want).then(() => buildWeekTrack(want));
            }
        }
        function markMonthSelection(date) {
            elBody.querySelectorAll('.ac-cell').forEach((c) => {
                c.classList.toggle('ac-sel', c.dataset.date === date);
            });
        }

        // 月グリッドの中身だけを差し替える。行数もセル高も変わらないので高さは動かない。
        function refreshMonthGrid() {
            const wrap = elBody.querySelector('.ac-monthwrap');
            if (!wrap) return;
            const before = elBody.scrollHeight;
            const top = elBody.scrollTop;
            const holder = el('div');
            renderMonth(holder);
            const fresh = holder.querySelector('.ac-monthwrap');
            if (fresh) wrap.replaceWith(fresh);
            // 念のため高さが動いたぶんだけ補正する(見ている位置を動かさない)。
            // 動いていないのに scrollTop を書くと、iOS は慣性スクロールを止めてしまう。
            const moved = elBody.scrollHeight - before;
            if (moved) elBody.scrollTop = top + moved;
        }

        // タイムラインの組み替えは1つずつ順番に行う。
        // 起動直後に前後の日を足している最中に日付を押されると、両方が同時に
        // 区画を足し引きして並びが壊れる(実際に区画が欠けた状態を確認、2026-09-05)。
        let tlQueue = Promise.resolve();
        // 日付の移動が待っている間は、前後の日の読み込みを途中で切り上げて先を譲る。
        // (起動直後の読み込みが終わるまでタップが待たされると、反応が鈍く感じる)
        let tlNavWaiting = 0;
        let tlNavCount = 0;       // 利用者の操作で移動した回数(起動処理が後から上書きしないため)
        function tlRun(fn) {
            const next = tlQueue.then(fn, fn);
            tlQueue = next.catch(() => {});
            return next;
        }
        function tlRunNav(fn) {
            tlNavWaiting += 1;
            tlNavCount += 1;
            return tlRun(() => { tlNavWaiting -= 1; return fn(); });
        }

        // 前後へ日を足す。上へ足すときは、増えた高さぶんスクロールを送って
        // 「見ている現場が突然動く」ことがないようにする。
        async function extendTimelineNow(dir) {
            if (TL_SINGLE_DAY) return;
            // 1日ずつ読んでは並べる。途中で日付の移動が入ったらそこで切り上げる。
            for (let i = 0; i < TL_STEP; i += 1) {
                const tl = timelineEl();
                if (!tl || tlNavWaiting) break;
                const span = Math.round((Date.parse(state.tl.to) - Date.parse(state.tl.from)) / 86400000) + 1;
                if (span >= TL_MAX_DAYS) break;
                const d = dir > 0 ? addDays(state.tl.to, 1) : addDays(state.tl.from, -1);
                // eslint-disable-next-line no-await-in-loop
                await loadDayData(d);
                const tl2 = timelineEl();
                if (!tl2) break;
                if (dir > 0) {
                    tl2.append(buildDaySection(d));
                    state.tl.to = d;
                } else {
                    // 前の日を足すと scrollTop を書き換える必要があり、指で動かしている最中や
                    // 慣性中に書くと iOS は動きを止める。落ち着いてから足す。
                    await scrollIdle();
                    const tl3 = timelineEl();
                    if (!tl3) break;
                    const beforeH = elBody.scrollHeight;
                    const beforeTop = elBody.scrollTop;
                    tl3.prepend(buildDaySection(d));
                    state.tl.from = d;
                    const grown = elBody.scrollHeight - beforeH;
                    if (grown) elBody.scrollTop = beforeTop + grown;
                }
            }
            focusDate(state.selected);
        }
        function extendTimeline(dir) { return tlRun(() => extendTimelineNow(dir)); }

        // 月全体表示 → 週間固定+日別連続スクロール。
        // すでに読み込んである範囲の日なら、通信も組み直しもせずその日の位置へ送る。
        function enterDayMode(date) { return tlRunNav(() => enterDayModeNow(date)); }
        async function enterDayModeNow(date) {
            const wasMonth = state.mobileMode === 'month';
            state.mobileMode = 'day';
            const inRange = state.tl.from && state.tl.to
                && date >= state.tl.from && date <= state.tl.to;
            if (!inRange) { await rebuildTimelineNow(date); if (wasMonth) fadeModeSwitch(); return; }
            if (!state.days.has(date)) await loadDayData(date);
            focusDate(date);
            state.year = Number(date.slice(0, 4));
            state.month = Number(date.slice(5, 7));
            state.weekStart = mondayOf(date);
            render({ resetScroll: true });
            renderWeekStrip();
            const tl = timelineEl();
            const sec = tl && tl.querySelector(`.ac-daysec[data-date="${date}"]`);
            if (sec) {
                elBody.scrollTop = Math.max(0, sec.getBoundingClientRect().top
                    - elBody.getBoundingClientRect().top + elBody.scrollTop);
            }
            if (wasMonth) fadeModeSwitch();
        }

        // 上部バーのボタン。開いていれば閉じ、閉じていれば開く。
        function toggleMonthPanel() {
            return state.mobileMode === 'month' ? closeMonthPanel() : openMonthPanel();
        }
        // 配置一覧へ戻る(いま選んでいる日の位置から見せる)。
        function closeMonthPanel() { return enterDayMode(state.selected); }

        // 週間固定+日別 → 月全体表示。いま見ていた日をそのまま選択日として残す。
        function openMonthPanel() { return tlRunNav(() => backToMonthNow()); }
        async function backToMonthNow() {
            const date = viewedDate() || state.selected;
            focusDate(date);
            state.year = Number(date.slice(0, 4));
            state.month = Number(date.slice(5, 7));
            state.weekStart = mondayOf(date);
            state.mobileMode = 'month';
            // 見ていた日の月と手元の月データが違う場合だけ読み直す(そのまま描くと別の月が出る)
            if (state.monthLoaded !== `${state.year}-${state.month}`) await loadMonth();
            render({ resetScroll: true });
            fadeModeSwitch();
        }

        // 切り替えの見え方。画面が入れ替わったことだけ分かればよいので、
        // 位置に影響しない短いフェードにする(高さを動かすとカクつきの原因になる)。
        let fadeTimer = null;
        function fadeModeSwitch() {
            root.classList.remove('ac-modeswitch');
            void root.offsetWidth;
            root.classList.add('ac-modeswitch');
            clearTimeout(fadeTimer);
            fadeTimer = setTimeout(() => root.classList.remove('ac-modeswitch'), 260);
        }

        function onTimelineScroll() {
            if (isWide() || state.view === 'me') return;
            if (TL_SINGLE_DAY) return;   // 1日ぶんだけ。スクロールで日付は変わらない
            const tl = timelineEl();
            if (!tl) return;
            syncViewedDate(viewedDate());
            const bodyTop = elBody.getBoundingClientRect().top;
            const bottomGap = elBody.scrollHeight - (elBody.scrollTop + elBody.clientHeight);
            const first = tl.firstElementChild;
            const firstTop = first ? first.getBoundingClientRect().top - bodyTop : 0;
            if (bottomGap < TL_EDGE) extendTimeline(1);
            else if (firstTop > -TL_EDGE_UP) extendTimeline(-1);
        }

        // 週表示や月グリッドから日を選んだとき。画面を作り直さず、その日の区画へ送る。
        function goToDaySection(date, smooth) { return tlRunNav(() => goToDaySectionNow(date, smooth)); }
        async function goToDaySectionNow(date, smooth) {
            // 月間カレンダーを開いている最中は、一覧へ勝手に戻さない
            if (state.mobileMode === 'month') return;
            const tl = timelineEl();
            if (!tl) { selectDate(date); return; }
            if (TL_SINGLE_DAY) { await showDayCore(date, 0); return; }
            // 範囲の外なら、届くまで足す。遠すぎる場合はそこを中心に組み直す。
            if (date < state.tl.from || date > state.tl.to) {
                const gapDays = Math.abs(Math.round(
                    (Date.parse(date) - Date.parse(state.selected)) / 86400000));
                if (gapDays > TL_MAX_DAYS / 2) { await rebuildTimelineNow(date); return; }
                const dir = date > state.tl.to ? 1 : -1;
                let guard = 0;
                while ((dir > 0 ? date > state.tl.to : date < state.tl.from) && guard < 20) {
                    guard += 1;
                    const from = state.tl.from; const to = state.tl.to;
                    // eslint-disable-next-line no-await-in-loop
                    await extendTimelineNow(dir);
                    // 上限に達して1日も増えなかった場合は、組み直しへ回す
                    if (state.tl.from === from && state.tl.to === to) break;
                }
            }
            const sec = timelineEl() && timelineEl().querySelector(`.ac-daysec[data-date="${date}"]`);
            if (!sec) { await rebuildTimelineNow(date); return; }
            const top = sec.getBoundingClientRect().top - elBody.getBoundingClientRect().top
                + elBody.scrollTop;
            if (smooth && typeof elBody.scrollTo === 'function') {
                elBody.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
            } else {
                elBody.scrollTop = Math.max(0, top);
            }
            syncViewedDate(date);
        }

        // ---------------------------------------------------------------
        // 1日ぶんだけを出す日別表示(TL_SINGLE_DAY)。前後の日へは横スワイプか、
        // 日の最後にある「前の日 / 次の日」ボタンで動く。縦スクロールはその日の中だけ。
        // ---------------------------------------------------------------
        const DAY_FRESH_MS = 60 * 1000;
        // 警告・確認状況だけを取る(描かない)。失敗しても日別の配置そのものは出す。
        async function loadDayDetailData(date) {
            if (!state.canEdit) return null;
            try {
                const [issues, confirmation] = await Promise.all([
                    readRpc('assignment_validate_day', { p_employee_code: me, p_date: date }),
                    readRpc('assignment_get_confirmation_status', { p_employee_code: me, p_date: date }),
                ]);
                return { issues, confirmation };
            } catch (e) { return null; }
        }
        let swipeTarget = null;   // 連続スワイプで、まだ描いていない移動先
        function showDay(date, dir) { return tlRunNav(() => showDayCore(date, dir || 0)); }
        async function showDayCore(date, dir) {
            if (!date) return;
            const cur = timelineEl();
            // すでにその日だけが出ているなら何もしない(起動直後の位置合わせ等)。
            // 読み込み失敗の表示(data-error)は「出ている」に数えず、取り直せるようにする。
            if (cur && state.tl.from === date && state.tl.to === date
                && cur.querySelector(`.ac-daysec[data-date="${date}"]:not([data-error])`)) {
                if (state.selected !== date) applyViewedDate(date);
                return;
            }
            // 配置・警告・確認状況を「出す前に」まとめて取る。配置だけ先に出して警告帯が後から
            // 差し込まれると、読んでいる/押そうとしている位置が動いてしまう(ボタンの押し損ねの原因)。
            // 手元にあっても1分より古ければ取り直す(他の人の登録が反映されないままにしない)。
            const cached = state.days.get(date);
            const usable = cached && (cached.full || !state.canEdit) && (Date.now() - (cached.at || 0) < DAY_FRESH_MS);
            let rec = cached;
            if (!usable) {
                const [r, detail] = await Promise.all([loadDayData(date, true), loadDayDetailData(date)]);
                rec = r;
                if (rec && detail) {
                    rec.issues = detail.issues; rec.confirmation = detail.confirmation;
                    rec.full = true; rec.at = Date.now();
                }
            }
            if (tlNavWaiting) return;            // 後ろに別の移動が待っている。この日は描かずに譲る
            const tl = timelineEl();
            if (!tl || state.mobileMode === 'month' || isWide() || state.view === 'me') return;
            // 取得に失敗したときも、移動先の日を出す(スワイプしても何も起きないように見せない)。
            // ただし「配置なし」とは絶対に出さない(読めていないだけの日に二重登録させないため)。
            const fresh = rec ? buildDaySection(date) : buildDayErrorSection(date);
            if (dir) fresh.classList.add(dir > 0 ? 'ac-slide-next' : 'ac-slide-prev');
            tl.innerHTML = '';
            tl.append(fresh);
            state.tl.from = date;
            state.tl.to = date;
            elBody.scrollTop = 0;
            applyViewedDate(date);
            if (dir) setTimeout(() => { fresh.classList.remove('ac-slide-next', 'ac-slide-prev'); }, 300);
        }
        function buildDayErrorSection(date) {
            const sec = el('div', 'ac-daysec');
            sec.dataset.date = date;
            sec.dataset.error = '1';
            const box = el('div', 'ac-day');
            const head = el('div', 'ac-dayhead');
            head.append(el('div', 'ac-daytitle', labelDate(date)));
            box.append(head);
            box.append(el('div', 'ac-empty',
                '読み込めませんでした。通信が混んでいることがあります。この日の配置は、読み込めるまで追加しないでください。'));
            const retry = el('button', 'ac-btn ac-primary', 'もう一度読み込む');
            retry.type = 'button';
            retry.style.margin = '0 12px 16px';
            retry.addEventListener('click', () => { state.days.delete(date); showDay(date, 0); });
            box.append(retry);
            sec.append(box);
            sec.append(buildDayNav(date));
            return sec;
        }
        function buildDayNav(date) {
            const nav = el('div', 'ac-daynav');
            const prev = el('button', 'ac-daynavbtn', `◀ ${labelDate(addDays(date, -1))}`);
            const next = el('button', 'ac-daynavbtn', `${labelDate(addDays(date, 1))} ▶`);
            prev.type = 'button'; next.type = 'button';
            prev.addEventListener('click', () => stepDay(-1));
            next.addEventListener('click', () => stepDay(1));
            nav.append(prev, next);
            return nav;
        }
        // 前の日・次の日へ1日動く。続けて押した/スワイプしたときは、まだ描いていない移動先から数える。
        let dayNavPending = 0;
        function stepDay(dir) {
            const base = (dayNavPending > 0 && swipeTarget) ? swipeTarget : state.selected;
            swipeTarget = addDays(base, dir);
            dayNavPending += 1;
            const p = showDay(swipeTarget, dir);
            p.catch(() => {}).then(() => { dayNavPending -= 1; });
            return p;
        }
        // 横にスクロールする部品(社員チップの列など)の上から始めた指の動きは、日付送りに使わない。
        function insideHScroll(node) {
            for (let n = node; n && n !== elBody; n = n.parentElement) {
                const tag = n.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
                if (n.scrollWidth > n.clientWidth + 2) {
                    const ox = window.getComputedStyle(n).overflowX;
                    if (ox === 'auto' || ox === 'scroll') return true;
                }
            }
            return false;
        }
        let dsx = null; let dsy = null; let dst = 0; let dsBlocked = false;
        elBody.addEventListener('touchstart', (ev) => {
            if (ev.touches.length !== 1) { dsx = null; return; }
            dsx = ev.touches[0].clientX; dsy = ev.touches[0].clientY; dst = Date.now();
            dsBlocked = insideHScroll(ev.target);
        }, { passive: true });
        elBody.addEventListener('touchcancel', () => { dsx = null; }, { passive: true });
        elBody.addEventListener('touchend', (ev) => {
            if (dsx === null) return;
            const x0 = dsx; const y0 = dsy; const t0 = dst; const blocked = dsBlocked;
            dsx = null;
            if (blocked || !TL_SINGLE_DAY || isWide() || state.view === 'me' || state.mobileMode === 'month') return;
            if (!timelineEl() || root.querySelector('.ac-sheet')) return;
            const t = ev.changedTouches[0];
            const dx = t.clientX - x0; const dy = t.clientY - y0;
            // 縦スクロールの途中で誤って日が変わらないよう、横が明確に大きいときだけ拾う
            if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.8 || Date.now() - t0 > 800) return;
            stepDay(dx < 0 ? 1 : -1);
        }, { passive: true });

        function rebuildTimeline(date) { return tlRunNav(() => rebuildTimelineNow(date)); }
        async function rebuildTimelineNow(date) {
            state.selected = date;
            state.year = Number(date.slice(0, 4));
            state.month = Number(date.slice(5, 7));
            state.weekStart = mondayOf(date);
            // 起動時と同じ理由で、まず選んだ日だけ描いてから前後を足す。
            state.tl.from = date;
            state.tl.to = date;
            await Promise.all([loadMonth(), loadDayData(date)]);
            focusDate(date);
            render();
            // 組み直した直後は、選んだ日の先頭から見せる
            const tl = timelineEl();
            const sec = tl && tl.querySelector(`.ac-daysec[data-date="${date}"]`);
            if (sec) {
                elBody.scrollTop = Math.max(0, sec.getBoundingClientRect().top
                    - elBody.getBoundingClientRect().top + elBody.scrollTop);
            }
            renderWeekStrip();
            await extendTimelineNow(1);
            await extendTimelineNow(1);
            await extendTimelineNow(-1);
        }

        function renderDay(container) {
            const day = state.day_data;
            const wrap = el('div', 'ac-day');

            // 操作バーは「情報行」と「操作行」の2段に固定する。
            // 以前は1行に全ボタンを詰めて横スクロールさせていたため、
            // スクロール位置によってボタンの位置が毎回変わり、押し間違えやすかった。
            const head = el('div', 'ac-dayhead');

            const info = el('div', 'ac-dayinfo');
            const title = el('div', 'ac-daytitle', labelDate(state.selected));
            const rokuFull = rokuyouOf(state.selected);
            if (rokuFull) {
                title.append(el('span', 'ac-rokuyou-full' + (rokuFull === '友引' ? ' ac-tomobiki' : ''), rokuFull));
            }
            if (day && day.holiday) title.append(el('span', 'ac-hol', day.holiday));
            info.append(title);
            // 人数は2段に分ける。狭いスマホで1行に詰め込むと右端が切れて
            // 「時間重複」「確認」が見えなくなるため(実機で確認済み)。
            //   1段目: 職人35 / 事務2 / 運搬5 / 計42   ← まず知りたいのは役割
            //   2段目: 自社25 / 外注17 と 重複・確認    ← 所属の内訳は補助
            // どの数も同じ人を二度数えない(サーバー側で employee_id 単位に1区分へ寄せている)。
            if (day && day.headcount && (day.headcount.total > 0 || day.headcount.sub_contract_sites > 0)) {
                const h = day.headcount;
                const roleRow = el('div', 'ac-hcrow');
                const put = (cls, label, n, tip) => {
                    if (!n) return;
                    const b = el('span', `ac-hc ${cls}`, `${label}${n}`);
                    b.title = tip;
                    roleRow.append(b);
                };
                put('ac-hc-craft', '職人', h.craft, '自社の職人。同じ人が複数現場に入っていても1人として数えます。');
                put('ac-hc-office', '事務', h.office, '事務・総務・経理など、現場に出ない社員。');
                put('ac-hc-sales', '営業', h.sales, '営業の社員、またはその日ずっと営業活動だった社員。');
                put('ac-hc-doba', '土場', h.doba, '土場担当の社員、またはその日は土場に入った社員。');
                put('ac-hc-sub', '外注', h.sub, '外注の作業人数。会社まとめの行は登録された人数で数えます。');
                // 運搬は「自社社員の運搬」と「協力会社の運搬」で意味が違うので分けて出す
                // (2026-09-04)。同じ外注人員が午前作業・午後運搬でも、計では二重に数えない。
                put('ac-hc-haul', '運搬', h.own_haul, '自社社員のうち、運搬だけを担当した人の数。運んでそのまま現場で働く人は職人として数えます。');
                put('ac-hc-subhaul', '外注運搬', h.sub_haul, '協力会社・外注人員のうち、運搬を担当した人数。同じ人が午前作業・午後運搬でも「計」では二重に数えません。');
                // 「その他」は押すと内訳(研修・健康診断など、種別ごと)が開く。
                // 上部を詰め込まないため、通常は人数だけを出す。
                if (h.other > 0) {
                    const ob = el('button', 'ac-hc ac-hc-other ac-hc-tap', `その他${h.other}`);
                    ob.title = 'その日ずっと現場以外の用事だった人。押すと内訳が見られます。';
                    ob.addEventListener('click', () => openOtherBreakdown(h));
                    roleRow.append(ob);
                }
                roleRow.append(el('span', 'ac-hc ac-hc-total', `計${h.total}人`));
                // 下請け請負は人数を把握していないので計人数には入れない。
                // 代わりに「今日動いている請負現場が何件あるか」を出す。
                if (h.sub_contract_sites > 0) {
                    const sc = el('span', 'ac-hc ac-hc-contract', `下請け請負${h.sub_contract_sites}現場`);
                    sc.title = '協力会社へ丸ごと請負で渡している稼働中の現場数です。人数は把握していないため計人数には含めません。';
                    roleRow.append(sc);
                }
                info.append(roleRow);

                const subRow = el('div', 'ac-hcrow ac-hcrow2');
                const own = el('span', 'ac-hc ac-hc-own', `自社${h.employees}`);
                own.title = '自社社員の実人数。二重配置されていても1人として数えます。';
                subRow.append(own);
                if (h.double_booked > 0) {
                    const db = el('span', 'ac-hc ac-hc-warn', `⚠時間重複${h.double_booked}`);
                    db.title = '同じ社員の時間帯が重なっている人数。午前A現場→午後B現場のように重なっていない移動は数えません。';
                    subRow.append(db);
                }
                if (state.confirmation && Number(state.confirmation.total) > 0) {
                    const c = state.confirmation;
                    const okAll = Number(c.confirmed) === Number(c.total);
                    // 母数は社員のみ(外注はポータルのアカウントを持たないため確認できない)
                    const b = el('span', 'ac-hc' + (okAll ? ' ac-hc-ok' : ' ac-hc-warn'), `確認${c.confirmed}/${c.total}`);
                    b.title = '確認できるのは社員のみです。外注は母数に含めていません。';
                    subRow.append(b);
                    if (Number(c.important_total) > 0) {
                        const okImp = Number(c.important_confirmed) === Number(c.important_total);
                        subRow.append(el('span', 'ac-hc' + (okImp ? ' ac-hc-ok' : ' ac-hc-warn'),
                            `重要${c.important_confirmed}/${c.important_total}`));
                    }
                }
                info.append(subRow);
            }
            head.append(info);

            if (state.canEdit) {
                const bar = el('div', 'ac-daybar');
                // いちばん使う「配置を追加」を最も大きく、いちばん押しやすい位置に置く
                const add = el('button', 'ac-actbtn ac-actmain', '＋ 配置を追加');
                add.addEventListener('click', () => openEntrySheet(null));
                // 2026-09-14追加: 現場・社員を指定しない一言メモ。「配置を追加」より
                // 手数を減らしたいという要望のため、誰でも押せる位置に独立ボタンで置く。
                const memo = el('button', 'ac-actbtn ac-actmemo', '📝 メモ');
                memo.title = '現場・社員を指定しない一言メモをサッと登録します';
                memo.addEventListener('click', () => openMemoSheet());
                const more = el('button', 'ac-actbtn ac-actmore', '⋯');
                more.title = 'その他の操作';
                more.addEventListener('click', openDayMenuSheet);
                // 「確定して通知」はその日の全員へ通知が飛ぶため、配置担当・管理者のみ。
                if (state.isAdmin) {
                    const conf = el('button', 'ac-actbtn ac-actsub', '確定して通知');
                    conf.addEventListener('click', confirmDay);
                    bar.append(add, memo, conf, more);
                } else {
                    bar.append(add, memo, more);
                }
                head.append(bar);
            }
            wrap.append(head);

            if (state.canEdit && state.issues && state.issues.issues && state.issues.issues.length) {
                const box = el('div', 'ac-issues');
                // 警告は「重大さ」ではなく「件数」で畳む。
                // 時間の重なりは1人ずつ1件になるため、実データで15件出た日は警告だけで
                // 2000px近くになり、現場が1件も見えなかった(2026-09-05 実機相当データで確認)。
                // 重要なもの(error)を先頭へ寄せたうえで先頭2件だけ出し、残りは件数で畳む。
                // 畳んでも「何が何件あるか」は必ず読めるようにする。
                // 畳んでいるあいだは見出しの1行だけにする。1件でも本文を出すと
                // 承認・編集のボタン2つが付いて100px近く使い、現場が1つ隠れる。
                const ISSUE_PREVIEW = 0;
                const rank = (x) => (x.severity === 'error' ? 0 : (x.severity === 'warning' ? 1 : 2));
                const all = state.issues.issues.slice().sort((a, b) => rank(a) - rank(b));
                const collapse = all.length > 1 && !state.issuesOpen;
                const shown = collapse ? all.slice(0, ISSUE_PREVIEW) : all;
                const foldable = all.length > 1;
                if (foldable) {
                    const kinds = {};
                    const add = (k) => { kinds[k] = (kinds[k] || 0) + 1; };
                    for (const x of all) {
                        if (x.rule === 'no_leader') add('職長が未定');
                        else if (x.rule === 'double_booking' || x.rule === 'vehicle_conflict') add('時間の重なり');
                        else if (x.rule === 'double_booking_approved' || x.rule === 'vehicle_conflict_approved') add('承認済みの重なり');
                        else add('その他');
                    }
                    const label = Object.entries(kinds).map(([k, v]) => `${k} ${v}件`).join(' / ');
                    const bar = el('button', 'ac-issuefold', collapse
                        ? `▼ 確認したいこと ${all.length}件（${label}）›`
                        : `▲ 確認したいこと ${all.length}件（${label}）を畳む`);
                    bar.addEventListener('click', () => { state.issuesOpen = !state.issuesOpen; render(); });
                    box.append(bar);
                }
                for (const i of shown) {
                    const line = el('div', 'ac-issue ac-' + i.severity, i.message);
                    // 意図した複数現場配置なら承認して警告から外せるようにする。
                    // 本当に危険な二重配置が警告の山に埋もれないようにするため。
                    // 「職長が指定されていません」は押すとその現場の編集が開く。
                    // 警告だけ出して直す場所が無い状態にしない。
                    if (i.rule === 'no_leader') {
                        const target = (state.day_data && state.day_data.schedules || [])
                            .find((s2) => s2.label === i.label || (i.message || '').includes(s2.label));
                        if (target) {
                            line.classList.add('ac-issue-tap');
                            line.append(el('span', 'ac-issuego', '職長を決める ›'));
                            line.addEventListener('click', () => openLeaderSheet(target));
                        }
                    }
                    if (i.rule === 'double_booking' && i.employee_code) {
                        const row = el('div', 'ac-issuebtns');
                        const b = el('button', 'ac-btn ac-sm', '意図した配置として承認');
                        b.addEventListener('click', () => approveDoubleBooking(i.employee_code, true));
                        // 承認だけでは「直したい」場合に一覧から自分で探し直す必要があった。
                        // どの配置を直すかをその場で選べるようにする。
                        const e = el('button', 'ac-btn ac-sm ac-primary', '編集する');
                        e.addEventListener('click', () => openIssueEditPicker(i));
                        row.append(b, e);
                        line.append(row);
                    } else if (i.rule === 'double_booking_approved' && i.employee_code) {
                        const row = el('div', 'ac-issuebtns');
                        const b = el('button', 'ac-btn ac-sm', '承認を取り消す');
                        b.addEventListener('click', () => approveDoubleBooking(i.employee_code, false));
                        const e = el('button', 'ac-btn ac-sm', '編集する');
                        e.addEventListener('click', () => openIssueEditPicker(i));
                        row.append(b, e);
                        line.append(row);
                    }
                    box.append(line);
                }
                wrap.append(box);
            }

            if (!day || !day.schedules.length) {
                wrap.append(el('div', 'ac-empty', 'この日の配置はまだ登録されていません'));
            } else {
                const unconfirmedBySchedule = new Map(
                    ((state.confirmation && state.confirmation.sites) || []).map((s) => [s.schedule_id, s]));
                for (const s of day.schedules) {
                    wrap.append(renderSchedule(s, unconfirmedBySchedule.get(s.id)));
                }
            }
            container.append(wrap);
        }
        // 月グリッドの左右スワイプで前月・翌月へ。LifeBearと同じ手の動きで月を送れるようにする。
        // (年単位の移動は「日付」ボタンからの直接指定で行う。スワイプだけに頼らせない)
        function attachSwipe(target) {
            let x0 = null, y0 = null, moved = false;
            target.addEventListener('touchstart', (ev) => {
                if (ev.touches.length !== 1) { x0 = null; return; }
                x0 = ev.touches[0].clientX; y0 = ev.touches[0].clientY; moved = false;
            }, { passive: true });
            target.addEventListener('touchmove', (ev) => {
                if (x0 === null) return;
                const dx = ev.touches[0].clientX - x0;
                const dy = ev.touches[0].clientY - y0;
                // 縦スクロールの途中で誤って月が変わらないよう、横方向が明確に優位なときだけ拾う
                if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.8) moved = true;
            }, { passive: true });
            target.addEventListener('touchend', (ev) => {
                if (x0 === null || !moved) { x0 = null; return; }
                const dx = ev.changedTouches[0].clientX - x0;
                x0 = null;
                shiftMonth(dx < 0 ? 1 : -1);
            }, { passive: true });
        }

        // 日をタップしたら、月グリッドを丸ごとスクロールさせずに日別詳細まで自動で送る
        // (毎回自分でスクロールさせると、翌日の配置を確認する操作が1手増える)。
        function scrollToDayPanel() {
            // PCは右カラムに日別詳細が常に出ているので動かす必要がない。
            if (isWide()) return;
            const panel = elBody.querySelector('.ac-day');
            if (!panel) return;
            // スクロールするのは .ac-bodywrap だけ(ヘッダーと日付バーはその外にある)
            const top = panel.getBoundingClientRect().top - elBody.getBoundingClientRect().top + elBody.scrollTop;
            // smoothは環境によって無視されスクロール自体が起きないことがあるため即時移動にする。
            elBody.scrollTop = Math.max(0, top);
            // プログラムからのスクロールでは scroll イベントに頼らず直接判定する
            syncWeekStripVisibility();
        }

        function actionBtn(label, onClick, extra) {
            const b = el('button', 'ac-btn ac-sm' + (extra ? ' ' + extra : ''), label);
            b.addEventListener('click', onClick);
            return b;
        }

        function renderSchedule(s, conf) {
            const box = el('div', 'ac-sched');
            box.dataset.id = s.id;
            // 左帯は種別色。下請け応援・下請け請負は専用色にして、流し見でも区別できる。
            const smode = modeInfo(s);
            box.style.borderLeftColor = modeColor(s);
            if (smode.cls) box.classList.add('ac-subc', smode.cls);

            // 現場ヘッダーは独立した大きなタップ領域にする。
            // 人数の多い現場では社員名チップが画面を埋め、現場自体を押しにくかった。
            const top = el('div', 'ac-schedtop ac-sitehead');
            top.setAttribute('role', 'button');
            top.title = '現場の配置詳細を開く';
            top.addEventListener('click', (ev) => {
                if (ev.target.closest('.ac-ord')) return;
                openDetailSheet(s.id);
            });
            const name = el('div', 'ac-schedname', s.label);
            top.append(name);
            // 種別バッジ自体にも種別色を塗る。左の細い帯だけでは実機で見分けが付かない、
            // という指摘への対応。色だけに頼らないよう文字(仕事/常傭/応援…)は必ず出す。
            // メモ(現場・社員を指定しない簡易メモ)は種別バッジの代わりに専用バッジを出す。
            // 種別(仕事/常傭/その他…)はメモには意味を持たないため出さない。
            const catBadge = el('span', 'ac-badge ac-catbadge', s.is_memo ? '📝 メモ' : s.category_name);
            const catColor = s.is_memo ? MEMO_COLOR : (s.color || '#1a73e8');
            catBadge.style.background = catColor;
            catBadge.style.borderColor = catColor;
            catBadge.style.color = isLightColor(catColor) ? '#16202e' : '#fff';
            top.append(catBadge);
            // 稼働形態は種別より先に、いちばん目立つ位置へ出す。
            // 色が近い環境でも読み分けられるよう、必ず「下請け応援」「下請け請負」と書く。
            if (smode.cls) {
                const sc = el('span', 'ac-badge ac-subcbadge ' + smode.cls, smode.label);
                sc.style.background = smode.color;
                sc.style.borderColor = smode.color;
                sc.title = modeOf(s) === 'sub_contract'
                    ? '現場を丸ごと協力会社へ請負で渡しています。人数は把握していなくて構いません。'
                    : 'この日は自社社員が行かず、協力会社に応援で入ってもらう現場です。';
                top.append(sc);
            }
            if (s.status !== 'confirmed') top.append(el('span', 'ac-badge ac-warn', '未確定'));
            if (conf && Number(conf.total) > 0) {
                const ok = Number(conf.confirmed) === Number(conf.total);
                top.append(el('span', 'ac-badge' + (ok ? ' ac-ok' : ' ac-warn'), `${conf.confirmed}/${conf.total}確認`));
            }
            if (state.canEdit) {
                // 並び替えは↑↓を採用している。理由は README ではなくここに書く:
                // ドラッグ&ドロップは、手袋や片手操作、スクロールとの競合で現場では誤操作が多い。
                // ↑↓なら押す位置が固定で、連打で一気に上まで運べる。
                const up = el('button', 'ac-ord', '↑');
                up.title = '上へ';
                up.addEventListener('click', (ev) => { ev.stopPropagation(); moveScheduleOrder(s.id, -1); });
                const down = el('button', 'ac-ord', '↓');
                down.title = '下へ';
                down.addEventListener('click', (ev) => { ev.stopPropagation(); moveScheduleOrder(s.id, 1); });
                // 削除は詳細画面に集約する。一覧に置くと、見ようとして隣を押す事故が起きる。
                top.append(up, down);
            }
            box.append(top);

            // 現場名の右に人数を大きく出す(「京田辺 4人」が一目で読めることを優先)。
            // 人数は「その現場で実際に作業する人」。運搬は別バッジにする。
            // 下請け請負は人数を把握していないことが正常なので、0人と出さない。
            // メモは社員を指定しないため人数の概念が無く、「0人」は出さない。
            if (!s.is_memo) {
                const unknownHead = modeOf(s) === 'sub_contract' && !s.member_count;
                const cnt = el('span', 'ac-sitecount', unknownHead ? '人数未把握' : `${s.member_count}人`);
                if (unknownHead) cnt.classList.add('ac-sitecount-unknown');
                cnt.title = unknownHead
                    ? '下請け請負のため人数は把握していません(現場が稼働していることだけを記録しています)'
                    : (s.subcontractor_count > 0
                        ? `作業 社員 ${s.employee_count}人 / 外注 ${s.subcontractor_count}人`
                        : `作業 社員 ${s.employee_count}人`);
                top.insertBefore(cnt, top.children[1] || null);
            }
            // 職長は現場を回すうえで最初に見たい情報なので、現場名の帯に出す。
            const leader = (s.members || []).find((m) => isLeaderRole(m.role));
            if (leader) {
                const lb = el('span', 'ac-badge ac-leadbadge', `職長 ${leader.short_name || leader.name}`);
                lb.title = 'この現場の職長';
                top.insertBefore(lb, top.children[2] || null);
            } else if (s.leader_undecided) {
                // 「まだ誰も決めていない」ではなく「今は決められないと判断済み」の印。
                const ub = el('span', 'ac-badge ac-leadundecided', '職長未定');
                ub.title = '職長は今は決められないと判断済みです。あとから決められます。';
                top.insertBefore(ub, top.children[2] || null);
            }
            if (s.haul_count > 0) {
                const hb = el('span', 'ac-badge ac-haul', `🚚${s.haul_count}`);
                hb.title = 'この現場へ運搬で入っている人数です。作業人数とは別に数えています。';
                top.insertBefore(hb, top.children[2] || null);
            }

            const meta = [];
            if (s.is_memo && s.created_by_name) meta.push(`書いた人 ${s.created_by_name}`);
            if (s.meeting_time) meta.push(`集合 ${s.meeting_time}`);
            if (s.start_time) meta.push(`開始 ${s.start_time}`);
            if (s.end_time) meta.push(`終了 ${s.end_time}`);
            if (s.prime_contractor) meta.push(`元請 ${s.prime_contractor}`);
            // 内訳は外注が入っている現場だけ出す(全員社員の現場で毎回2行使わない)
            // 外注が入っている現場だけ内訳を出す。全員社員の現場は現場名の右の「4人」で足りる。
            if (s.subcontractor_count > 0) {
                meta.push(`社員${s.employee_count}人 外注${s.subcontractor_count}人`);
            }
            if (!s.counts_as_deployment) meta.push('※配置人数に含めない種別');
            if (meta.length) box.append(el('div', 'ac-schedmeta', meta.join(' ／ ')));

            // 通知済みなのに未確認の人だけを色で示す。未確認者の名前を別バッジで
            // もう一度並べると、同じ名前が2回出て日別詳細の行数が無駄に増える。
            const mem = el('div', 'ac-members');
            const MEM_PREVIEW = 5;
            const openAll = !!state.memberOpen[s.id];
            const memList = openAll ? s.members : s.members.slice(0, MEM_PREVIEW);
            for (const m of memList) {
                const confirmed = m.notification_status === 'confirmed';
                const waiting = m.notification_status === 'notified';
                const haul = m.assignment_kind === 'haul';
                const tag = memberRoleTag(m);
                const chip = el('span', 'ac-mem ac-role-' + tag.key
                    + (confirmed ? ' ac-confirmed' : (waiting ? ' ac-unconfirmed' : ''))
                    + (haul ? ' ac-haulmem' : '')
                    + (m.member_type === 'subcontractor' ? ' ac-sub' : ''), '');
                // 色だけに頼らず、必ず文字でも区分が分かるようにする(色覚差への配慮)。
                if (haul) chip.append(el('span', 'ac-haulmark', '🚚'));
                chip.append(el('span', 'ac-rtag', tag.label));
                chip.append(document.createTextNode(m.name || '(不明)'));
                if (isLeaderRole(m.role)) chip.append(el('span', 'ac-leadtag', '職長'));
                else if (m.role) chip.append(el('span', 'ac-role', m.role));
                // 現場と違う時間の人だけ時間を出す(全員に付けると一覧性が落ちる)
                if (!m.is_allday && (m.start_time || m.end_time || haul)) {
                    chip.append(el('span', 'ac-mt', m.time_label));
                } else if (m.meeting_time) {
                    chip.append(el('span', 'ac-mt', m.meeting_time));
                }
                // 運搬の車両は呼称だけ。ナンバーは名前を押した詳細で見せる。
                if (m.vehicle_id) chip.append(el('span', 'ac-vehicle', '🚚' + vehicleShort(m)));
                // 2026-09-02: 一覧の社員チップから直接操作できるようにした。
                // 「今日だけ役割を変える」「別現場へ移す」を現場詳細まで開かずに済ませたい、
                // という実機の要望による。押せることが分かるよう記号を付ける。
                if (m.member_type === 'employee' || m.subcontractor_worker_id) {
                    chip.classList.add('ac-tappable');
                    chip.append(el('span', 'ac-chevron', '▾'));
                    chip.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        // 変更後の戻り先は配置メンバー一覧。カレンダーまで戻さない。
                        openMemberActionSheet(m, s, () => openMemberListSheet(s.id));
                    });
                }
                // (以前は)一覧では社員名をタップしても何も起きないようにしていた。
                // 人数の多い現場では名前チップが画面を埋めるため、
                // 現場を見たいのに社員を押してしまう事故が起きていた。
                // 「1人を別の現場へ移す」操作は現場詳細の中から行う。
                mem.append(chip);
            }
            if (s.members.length > memList.length) {
                const more = el('button', 'ac-memmore', `他${s.members.length - memList.length}人 ▾`);
                more.title = 'この現場の残りの人を表示します';
                more.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    state.memberOpen[s.id] = true;
                    render();
                });
                mem.append(more);
            } else if (openAll && s.members.length > MEM_PREVIEW) {
                const less = el('button', 'ac-memmore', '畳む ▴');
                less.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    delete state.memberOpen[s.id];
                    render();
                });
                mem.append(less);
            }
            box.append(mem);

            if (s.note) box.append(el('div', 'ac-note', s.note));

            // 行のタップは「見る」だけにする。編集は詳細画面の編集ボタンから。
            // 確認するつもりで触っただけで編集状態に入ってしまうのは誤操作の元になる。
            // 行全体ではなく現場ヘッダーを押したときだけ詳細を開く。
            // 社員名の並びを押しても何も起きないので、確認するつもりで
            // 触っただけで画面が変わる事故が起きない。
            return box;
        }

        // -----------------------------------------------------------
        // 配置の詳細(閲覧)。編集は明示的に編集ボタンを押したときだけ。
        // -----------------------------------------------------------
        function openDetailSheet(scheduleId) {
            const s = (state.day_data.schedules || []).find((x) => x.id === scheduleId);
            if (!s) return;
            const conf = ((state.confirmation && state.confirmation.sites) || []).find((c) => c.schedule_id === s.id);

            const footer = [];
            if (state.canEdit) {
                // メモは現場・社員を持たないので、配置の編集画面ではなくメモ専用の書き直し画面を開く。
                footer.push(sheetBtn('編集する', () => {
                    api.close();
                    if (s.is_memo) openMemoSheet(s); else openEntrySheet(s);
                }, 'ac-primary'));
                footer.push(sheetBtn('翌日へコピー', async () => {
                    api.close();
                    await copyScheduleToDate(s.id, s.label, addDays(state.selected, 1));
                }));
                footer.push(sheetBtn('削除', async () => { api.close(); await deleteSchedule(s); }, 'ac-danger'));
            }
            // 現場は文字列ではなく site_id で持っているので、将来の現場管理アプリ
            // (元請・工期・工程・写真・日報・請求)へそのまま渡せる。
            // 統合先が受け口(ctx.onOpenSite)を用意したときだけボタンを出す。
            if (s.site_id && ctx.onOpenSite) {
                footer.push(sheetBtn('現場管理を見る', () => { api.close(); ctx.onOpenSite(s.site_id); }));
            }

            const api = sheet(s.label, (box, sheetApi) => {
                function row(label, value) {
                    if (value === null || value === undefined || value === '') return;
                    const r = el('div', 'ac-drow');
                    r.append(el('div', 'ac-dlabel', label));
                    r.append(el('div', 'ac-dvalue', value));
                    box.append(r);
                }

                const head = el('div', 'ac-dhead');
                head.style.borderLeftColor = s.color || '#1a73e8';
                head.append(el('div', 'ac-dsite', s.label));
                const sub = [labelDate(state.selected), s.is_memo ? 'メモ' : s.category_name];
                if (s.status !== 'confirmed') sub.push('未確定');
                head.append(el('div', 'ac-dsub', sub.join(' ／ ')));
                // メモは社員を指定しないので「0人」は出さない(一覧のカードと同じ扱い)。
                if (!s.is_memo) head.append(el('div', 'ac-dcount', `${s.member_count}人`));
                box.append(head);

                row('日付', labelDate(state.selected) + (rokuyouOf(state.selected) ? `（${rokuyouOf(state.selected)}）` : ''));
                if (!s.is_memo) row('種別', s.category_name + (s.counts_as_deployment ? '' : '（配置人数に含めない）'));
                if (!s.is_memo) row('稼働形態', modeOf(s) === 'sub_contract'
                    ? '下請け請負（現場を丸ごと協力会社へ／人数は未把握でよい）'
                    : (modeOf(s) === 'sub_support'
                        ? '下請け応援（この日は自社が行かず協力会社に応援を依頼）'
                        : '通常（自社社員＋必要に応じて協力会社）'));
                if (s.prime_contractor) row('元請', s.prime_contractor);
                row('集合時間', s.meeting_time);
                row('開始 / 終了', [s.start_time, s.end_time].filter(Boolean).join(' 〜 '));

                const emps = s.members.filter((m) => m.member_type === 'employee' && m.assignment_kind !== 'haul');
                const hauls = s.members.filter((m) => m.assignment_kind === 'haul');
                // 外注の運搬は「運搬」の行にまとめて出す。ここにも出すと同じ会社が2回並ぶ。
                const subsCo = s.members.filter((m) => m.member_type === 'subcontractor_company'
                    && m.assignment_kind !== 'haul');
                const subsNamed = s.members.filter((m) => m.member_type === 'subcontractor');

                if (emps.length) {
                    const wrap2 = el('div', 'ac-members');
                    for (const m of emps) {
                        const dtag = memberRoleTag(m);
                        const chip = el('span', 'ac-mem ac-role-' + dtag.key
                            + (m.notification_status === 'confirmed' ? ' ac-confirmed' : ''), '');
                        chip.append(el('span', 'ac-rtag', dtag.label));
                        chip.append(document.createTextNode(m.name));
                        if (isLeaderRole(m.role)) chip.append(el('span', 'ac-leadtag', '職長'));
                        else if (m.role) chip.append(el('span', 'ac-role', m.role));
                        // 誰が何時から何時までいるのかは、詳細では必ず出す
                        chip.append(el('span', 'ac-mt', m.time_label || '終日'));
                        // 「1人を別の現場へ移す」操作はここに置く。
                        // 一覧に置くと、現場を見たいのに社員を押してしまう事故が起きた。
                        if (state.canEdit) {
                            chip.classList.add('ac-movable');
                            chip.addEventListener('click', () => { api.close(); openMemberActionSheet(m, s); });
                        }
                        wrap2.append(chip);
                    }
                    const r = el('div', 'ac-drow');
                    r.append(el('div', 'ac-dlabel', `社員（${emps.length}人）`));
                    r.append(wrap2);
                    box.append(r);
                }

                // 運搬は色ではなくアイコン+文字で、独立した行として出す
                if (hauls.length) {
                    const wrap3 = el('div', 'ac-members');
                    for (const m of hauls) {
                        const chip = el('span', 'ac-mem ac-haulmem'
                            + (m.notification_status === 'confirmed' ? ' ac-confirmed' : ''), '');
                        chip.append(el('span', 'ac-haulmark', '🚚運搬'));
                        chip.append(document.createTextNode(m.name));
                        chip.append(el('span', 'ac-mt', m.time_label || '終日'));
                        // 車両は呼称だけ。ナンバーは押したときの詳細で見せる。
                        if (m.vehicle_id) chip.append(el('span', 'ac-vehicle', '🚚' + vehicleShort(m)));
                        // 協力会社の行は人数で持つので、社員向けの作業員/運搬要員の区別は付けない。
                        // 運んでそのまま働く人は作業員。運搬だけの人が運搬要員。
                        if (m.member_type === 'subcontractor_company') {
                            chip.append(el('span', 'ac-role', '外注'));
                        } else {
                            chip.append(el('span', 'ac-role', m.is_haul_only ? '運搬要員' : '作業員'));
                        }
                        wrap3.append(chip);
                    }
                    const r = el('div', 'ac-drow');
                    r.append(el('div', 'ac-dlabel', `運搬（${hauls.length}人）`));
                    r.append(wrap3);
                    box.append(r);
                }

                for (const m of subsCo) {
                    const r = el('div', 'ac-drow');
                    r.append(el('div', 'ac-dlabel', '外注'));
                    const v = el('div', 'ac-dvalue');
                    v.append(el('div', 'ac-dstrong', `${m.company_name}　${m.headcount}人`));
                    // 作業員名は任意登録。入っているときだけ出す。
                    if (m.workers && m.workers.length) {
                        v.append(el('div', 'ac-dsmall', '（' + m.workers.map((w) => w.name + (w.phone ? ` ${w.phone}` : '')).join('、') + '）'));
                    } else {
                        v.append(el('div', 'ac-dsmall', '（作業員名は未登録）'));
                    }
                    r.append(v);
                    box.append(r);
                }
                if (subsNamed.length) row('外注（個人指定）', subsNamed.map((m) => m.name).join('、'));

                row('備考', s.note);
                if (s.important_note) {
                    const r = el('div', 'ac-drow');
                    r.append(el('div', 'ac-dlabel', '重要連絡'));
                    const v = el('div', 'ac-dvalue');
                    v.append(el('div', 'ac-important', s.important_note));
                    const done = s.members.filter((m) => m.member_type === 'employee' && m.important_confirmed_at).length;
                    const all = s.members.filter((m) => m.member_type === 'employee').length;
                    v.append(el('div', 'ac-dsmall', `本人確認 ${done}/${all}`));
                    r.append(v);
                    box.append(r);
                }
                if (conf && Number(conf.total) > 0) {
                    row('確認状況', `${conf.confirmed} / ${conf.total} 確認済み`
                        + (conf.unconfirmed_names ? `　未確認: ${conf.unconfirmed_names}` : ''));
                }

                // この予定に関する変更履歴
                const hist = el('div', 'ac-drow');
                hist.append(el('div', 'ac-dlabel', '変更履歴'));
                const hv = el('div', 'ac-dvalue', '読み込み中...');
                hist.append(hv);
                box.append(hist);
                rpc('assignment_get_change_log', { p_employee_code: me, p_date: state.selected })
                    .then((rows) => {
                        const mine = rows.filter((r) => (r.summary || '').includes(s.label)).slice(0, 6);
                        hv.textContent = '';
                        if (!mine.length) { hv.append(el('div', 'ac-dsmall', 'この予定の変更はまだありません')); return; }
                        for (const r of mine) {
                            const t = new Date(r.created_at);
                            hv.append(el('div', 'ac-dsmall',
                                `${pad(t.getHours())}:${pad(t.getMinutes())} ${r.changed_by} — ${r.summary}`));
                        }
                    })
                    .catch(() => { hv.textContent = '（履歴を取得できませんでした）'; });
            }, footer);
        }

        // -----------------------------------------------------------
        // その日の二次的な操作(操作バーの「⋯」)
        // -----------------------------------------------------------
        // 月の延べ人工。「月間売上 ÷ 月間人工」で1人工あたりの出来高を出すための数字。
        // 同じ社員が20日働けば20人工。1日の中で複数現場・作業+運搬でも、その日は1人工。
        // ---------------------------------------------------------------
        // 月次人工集計表(日付を横軸にした表)
        //
        // PCの広い画面では「行=社員/協力会社/現場、列=1〜31日、右端=合計」の
        // 表で見たい、という要望。棒グラフでは「誰が何日に出たか」が読めない。
        // 行の名前・日付ヘッダー・合計列は固定し、Excelのように位置を見失わない。
        // スマホでは31日を無理に縮めず、従来の縦型カードのまま。必要なときだけ
        // 「日別表を見る」で同じ表を横スクロールで開ける。
        // ---------------------------------------------------------------
        const MATRIX_HEAD = { employee: '社員', company: '協力会社', site: '現場', role: '区分' };
        const MATRIX_UNIT = { employee: '人工', company: '人工', site: '人工', role: '人' };

        function fmtNum(n) {
            const v = Number(n || 0);
            return Number.isInteger(v) ? String(v) : v.toFixed(1);
        }
        function dayClass(d) {
            if (d.holiday || d.dow === 0) return ' ac-sun';
            if (d.dow === 6) return ' ac-sat';
            return '';
        }

        function renderMatrix(box, data, kind) {
            const days = data.days || [];
            const rows = data.rows || [];
            if (!rows.length) {
                box.append(el('div', 'ac-empty', 'この月の集計対象はありません'));
                return;
            }
            const wrap = el('div', 'ac-mx');
            const table = el('table', 'ac-mxtable');

            const thead = el('thead');
            const hr = el('tr', 'ac-mx-headrow');
            hr.append(el('th', 'ac-mx-name', MATRIX_HEAD[kind] || ''));
            for (const d of days) {
                const th = el('th', 'ac-mx-day' + dayClass(d));
                th.append(el('span', 'ac-mx-d', String(d.day)));
                th.append(el('span', 'ac-mx-w', DOW_JP[d.dow]));
                if (d.holiday) th.title = d.holiday;
                hr.append(th);
            }
            hr.append(el('th', 'ac-mx-total', '合計'));
            thead.append(hr);

            // 日付ヘッダーのすぐ下に「日別合計」を固定する。
            // 値は表に出ているマスをそのまま足したもの。人別は1人1日1人工が
            // 上限なので、同じ日に2現場入っていてもここでは1として数える。
            const dayTotals = days.map((d) => rows.reduce(
                (a, r) => a + Number(((r.cells || {})[d.date] || {}).n || 0), 0));
            const grand = dayTotals.reduce((a, n) => a + n, 0);
            const sr = el('tr', 'ac-mx-sumrow');
            sr.append(el('th', 'ac-mx-name', '日別合計'));
            for (let i = 0; i < days.length; i += 1) {
                const td = el('th', 'ac-mx-day ac-mx-sum' + dayClass(days[i]),
                    dayTotals[i] > 0 ? fmtNum(dayTotals[i]) : '');
                sr.append(td);
            }
            sr.append(el('th', 'ac-mx-total', `${fmtNum(grand)} ${MATRIX_UNIT[kind]}`));
            thead.append(sr);
            table.append(thead);

            const tb = el('tbody');
            for (const row of rows) {
                const tr = el('tr');
                const th = el('th', 'ac-mx-name');
                th.append(el('div', 'ac-mx-rowname', row.name));
                if (row.sub) th.append(el('div', 'ac-mx-rowsub', row.sub));
                tr.append(th);
                for (const d of days) {
                    const c = (row.cells || {})[d.date];
                    const td = el('td', 'ac-mx-cell' + dayClass(d));
                    if (c && c.v) {
                        td.classList.add('ac-mx-has');
                        td.append(el('span', 'ac-mx-v', c.v));
                        if (c.off) td.classList.add('ac-mx-off');
                        if (c.contract) td.classList.add('ac-mx-contract');
                        // 同じ日に2件以上入っている印。合計は1人工のまま。
                        if (Number(c.parts) > 1) {
                            td.classList.add('ac-mx-multi');
                            td.append(el('span', 'ac-mx-parts', String(c.parts)));
                        }
                        td.title = `${labelDate(d.date)} ${row.name}`;
                        td.addEventListener('click', () => openMatrixCellSheet(kind, row, d));
                    }
                    tr.append(td);
                }
                const tt = el('td', 'ac-mx-total');
                tt.append(el('div', 'ac-mx-totalnum', `${fmtNum(row.total)} ${MATRIX_UNIT[kind]}`));
                if (row.total_sub) tt.append(el('div', 'ac-mx-totalsub', row.total_sub));
                tr.append(tt);
                tb.append(tr);
            }
            table.append(tb);
            wrap.append(table);
            box.append(wrap);

            // 日別合計の吸着位置は日付ヘッダーの実高さで決める。
            // 決め打ちにすると、PC/スマホや文字サイズの違いで1行ぶんずれる。
            const place = () => {
                const h = hr.getBoundingClientRect().height;
                if (!h) return;
                sr.querySelectorAll('th').forEach((th) => { th.style.top = `${Math.round(h)}px`; });
            };
            place();
            requestAnimationFrame(place);
            return { dayTotals, grand };
        }

        // 表の1マスを押したときの内訳。
        async function openMatrixCellSheet(kind, row, day) {
            let d = null;
            try {
                d = await rpc('assignment_get_matrix_cell', {
                    p_employee_code: me, p_date: day.date, p_kind: kind, p_key: row.key,
                });
            } catch (e) { fail(e); return; }

            sheet(`${row.name}　${labelDate(day.date)}`, (box) => {
                const list = el('div', 'ac-list ac-listfull');
                if (kind === 'employee') {
                    const tag = ROLE_LABELS[d.bucket] || ROLE_LABELS.craft;
                    box.append(el('div', 'ac-schedmeta',
                        `この日は「${tag.label}」として ${d.manday} 人工。`
                        + ((d.items || []).length > 1
                            ? '複数の現場に入っているので、時間の長さで按分した内訳を出しています'
                              + '(合計は1人工。二重には数えません)。' : '')));
                    for (const it of (d.items || [])) {
                        const r = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const rt = ROLE_LABELS[it.role] || ROLE_LABELS.craft;
                        nm.append(el('span', 'ac-rtag ac-role-' + rt.key, rt.label));
                        nm.append(el('span', 'ac-menutitle', it.site));
                        r.append(nm);
                        r.append(el('div', 'ac-sub2',
                            `${it.category}／${it.time || '終日'}／${fmtNum(it.manday)} 人工`
                            + (it.kind === 'haul' ? '（運搬）' : '')));
                        list.append(r);
                    }
                } else if (kind === 'company') {
                    box.append(el('div', 'ac-schedmeta',
                        `${fmtNum(d.manday)} 人工`
                        + (Number(d.contract_sites) ? `／下請け請負 ${d.contract_sites} 現場日` : '')));
                    for (const it of (d.items || [])) {
                        const r = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const mi = WORK_MODES[it.work_mode] || WORK_MODES.normal;
                        if (mi.short) {
                            const b = el('span', 'ac-badge ac-subcbadge ' + mi.cls, mi.label);
                            b.style.background = mi.color;
                            b.style.borderColor = mi.color;
                            nm.append(b);
                        }
                        nm.append(el('span', 'ac-menutitle', it.site));
                        r.append(nm);
                        r.append(el('div', 'ac-sub2',
                            it.headcount === null ? '人数未把握' : `${it.headcount} 人`));
                        list.append(r);
                    }
                } else if (kind === 'site') {
                    box.append(el('div', 'ac-schedmeta',
                        `自社 ${fmtNum(d.own)} 人工／外注 ${fmtNum(d.sub)} 人工`
                        + `／計 ${fmtNum(Number(d.own) + Number(d.sub))} 人工`
                        + (Number(d.contract_sites) ? `／下請け請負 ${d.contract_sites} 現場` : '')));
                    if ((d.employees || []).length) box.append(el('div', 'ac-label', '社員'));
                    for (const e of (d.employees || [])) {
                        const r = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const rt = ROLE_LABELS[e.role] || ROLE_LABELS.craft;
                        nm.append(el('span', 'ac-rtag ac-role-' + rt.key, rt.label));
                        nm.append(el('span', 'ac-menutitle', e.name));
                        r.append(nm);
                        r.append(el('div', 'ac-sub2', `${fmtNum(e.manday)} 人工`));
                        list.append(r);
                    }
                    if ((d.subs || []).length) {
                        const lb = el('div', 'ac-label', '外注');
                        list.append(lb);
                        for (const sb of d.subs) {
                            const r = el('div', 'ac-listitem ac-memrow');
                            const nm = el('div', 'ac-mrowname');
                            const mi = WORK_MODES[sb.work_mode] || WORK_MODES.normal;
                            if (mi.short) {
                                const b = el('span', 'ac-badge ac-subcbadge ' + mi.cls, mi.label);
                                b.style.background = mi.color;
                                b.style.borderColor = mi.color;
                                nm.append(b);
                            }
                            nm.append(el('span', 'ac-menutitle', sb.company || '(会社名なし)'));
                            r.append(nm);
                            r.append(el('div', 'ac-sub2',
                                sb.headcount === null ? '人数未把握' : `${sb.headcount} 人`));
                            list.append(r);
                        }
                    }
                } else {
                    box.append(el('div', 'ac-schedmeta',
                        `${d.title}として数えた社員 ${(d.names || []).length} 人`));
                    for (const n of (d.names || [])) {
                        const r = el('div', 'ac-listitem');
                        r.append(el('div', 'ac-menutitle', n));
                        list.append(r);
                    }
                }
                if (!list.children.length) list.append(el('div', 'ac-empty', '内訳はありません'));
                box.append(list);
            }, null, { tall: true });
        }

        // スマホから同じ表を見るための入口(横スクロールで確認する)。
        async function openMatrixSheet(kind) {
            let data = null;
            try {
                data = await rpc('assignment_get_month_matrix', {
                    p_employee_code: me, p_year: state.year, p_month: state.month, p_kind: kind,
                });
            } catch (e) { fail(e); return; }
            sheet(`${state.year}年${state.month}月 ${MATRIX_HEAD[kind]}別 日別表`, (box) => {
                box.classList.add('ac-mxmode');
                box.append(el('div', 'ac-schedmeta', '横にスクロールすると月末まで見られます。'
                    + 'マスを押すとその日の内訳が出ます。'));
                const host = el('div', 'ac-mxhost');
                box.append(host);
                renderMatrix(host, data, kind);
            }, null, { tall: true });
        }

        // 月間集計。役割別・人別・外注別・現場別の4つの切り口をタブで切り替える。
        // スマホで横スクロールにならないよう、どの切り口も「名前 + 人工」の1行リストにし、
        // 多い順に並べて長さの棒を添える(ランキングとして流し見できるようにする)。
        const MONTH_TABS = [['role', '役割別'], ['employee', '人別'], ['company', '外注別'], ['site', '現場別']];
        let monthTab = 'role';

        // 1行 = 名前 / 棒 / 数値。4つの切り口すべてで同じ形にする。
        function rankRow(name, value, unit, max, cls, sub) {
            const it = el('div', 'ac-listitem ac-rank');
            const head = el('div', 'ac-rankhead');
            head.append(el('div', 'ac-rankname', name));
            head.append(el('div', 'ac-dstrong', `${value} ${unit}`));
            it.append(head);
            const bar = el('div', 'ac-rankbar');
            const fill = el('div', 'ac-rankfill' + (cls ? ' ' + cls : ''));
            fill.style.width = `${max > 0 ? Math.max(2, Math.round((Number(value) / max) * 100)) : 0}%`;
            bar.append(fill);
            it.append(bar);
            if (sub) it.append(el('div', 'ac-sub2', sub));
            return it;
        }

        async function openMonthTotalSheet() {
            let head = null;
            try {
                head = await rpc('assignment_get_month_headcount',
                    { p_employee_code: me, p_year: state.year, p_month: state.month });
            } catch (e) { fail(e); return; }

            // 合計はシートの足元に固定して、一覧をスクロールしても見えたままにする。
            const totalBar = el('div', 'ac-sheettotal');
            sheet(`${state.year}年${state.month}月 の月間集計`, (box) => {
                const tabs = el('div', 'ac-tabs');
                const body = el('div');
                box.append(tabs, body);

                function drawTabs() {
                    tabs.innerHTML = '';
                    for (const [key, label] of MONTH_TABS) {
                        const t = el('button', 'ac-tab' + (monthTab === key ? ' ac-on' : ''), label);
                        t.addEventListener('click', () => {
                            if (monthTab === key) return;
                            monthTab = key; drawTabs(); draw();
                        });
                        tabs.append(t);
                    }
                }

                // PCは日付を横軸にした月次表、スマホは従来の縦型カード。
                // 役割別だけは合計カードも便利なので、PCでは切り替えられるようにする。
                let roleView = 'summary';
                function drawRoleSwitch(box) {
                    const sw = el('div', 'ac-tokens ac-roleswitch');
                    for (const [v, label] of [['summary', 'サマリー'], ['matrix', '日別表']]) {
                        const t = el('button', 'ac-token' + (roleView === v ? ' ac-on' : ''), label);
                        t.addEventListener('click', () => { if (roleView !== v) { roleView = v; draw(); } });
                        sw.append(t);
                    }
                    box.append(sw);
                }
                // 月合計は「表に出ている日別合計の総和」をそのまま出す。
                // 別経路で計算すると、丸めの差で画面上の数字と合計が食い違う。
                function matrixTotal(data, kind, sums) {
                    const days = (data.rows || []).reduce((a, r) => a + Number(r.total_sub ? parseInt(r.total_sub, 10) || 0 : 0), 0);
                    const unit = MATRIX_UNIT[kind];
                    setTotal(`${(data.rows || []).length} ${kind === 'employee' ? '人' : (kind === 'company' ? '社' : (kind === 'site' ? '現場' : '区分'))}`,
                        `合計 ${fmtNum(sums ? sums.grand : 0)} ${unit}` + (days ? `／下請け請負 ${days} 現場日` : ''));
                }

                async function draw() {
                    body.innerHTML = '';
                    body.className = '';
                    const useMatrix = isWide() && !(monthTab === 'role' && roleView === 'summary');
                    box.classList.toggle('ac-mxmode', useMatrix);
                    if (monthTab === 'role' && !useMatrix) {
                        if (isWide()) drawRoleSwitch(body);
                        drawRole(body);
                        return;
                    }
                    body.append(el('div', 'ac-empty', '読み込み中...'));
                    if (useMatrix) {
                        let data = null;
                        try {
                            data = await rpc('assignment_get_month_matrix', {
                                p_employee_code: me, p_year: state.year,
                                p_month: state.month, p_kind: monthTab,
                            });
                        } catch (e) { body.innerHTML = ''; fail(e); return; }
                        body.innerHTML = '';
                        body.classList.add('ac-mxhost');
                        if (monthTab === 'role') drawRoleSwitch(body);
                        const sums = renderMatrix(body, data, monthTab);
                        matrixTotal(data, monthTab, sums);
                        return;
                    }
                    let rows = [];
                    try {
                        rows = await rpc('assignment_get_month_breakdown', {
                            p_employee_code: me, p_year: state.year,
                            p_month: state.month, p_kind: monthTab,
                        }) || [];
                    } catch (e) { body.innerHTML = ''; fail(e); return; }
                    body.innerHTML = '';
                    if (monthTab === 'employee') drawEmployee(body, rows);
                    else if (monthTab === 'company') drawCompany(body, rows);
                    else drawSite(body, rows);
                    // スマホでも同じ表を見たいときの入口(横スクロールで確認する)。
                    const b = el('button', 'ac-btn', `${MATRIX_HEAD[monthTab]}別の日別表を見る`);
                    b.style.width = '100%';
                    b.style.marginTop = '8px';
                    b.addEventListener('click', () => openMatrixSheet(monthTab));
                    body.append(b);
                }

                drawTabs();
                draw();
            }, [totalBar], { tall: true, full: true });

            function setTotal(main, sub) {
                totalBar.innerHTML = '';
                totalBar.append(el('span', 'ac-sheettotal-main', main));
                if (sub) totalBar.append(el('span', 'ac-sheettotal-sub', sub));
            }

            // ---------------- 役割別 ----------------
            function drawRole(box) {
                const d = head;
                box.append(el('div', 'ac-schedmeta',
                    '延べ人工です。同じ人が20日働けば20人工、同じ日に何現場入っても1人工として数えます。'));
                const rows = [
                    ['職人', d.craft, 'ac-hc-craft'],
                    ['事務', d.office, 'ac-hc-office'],
                    ['営業', d.sales, 'ac-hc-sales'],
                    ['土場', d.doba, 'ac-hc-doba'],
                    ['外注', (d.sub_work === undefined ? d.sub : d.sub_work), 'ac-hc-sub'],
                    ['運搬', d.haul, 'ac-hc-haul'],
                    ['外注運搬', d.sub_haul || 0, 'ac-hc-subhaul'],
                    ['その他', d.other, 'ac-hc-other'],
                ];
                const list = el('div', 'ac-list');
                for (const [label, n, cls] of rows) {
                    const it = el('div', 'ac-listitem ac-mrow');
                    const nm = el('div', 'ac-mrowname');
                    nm.append(el('span', `ac-hc ${cls}`, label));
                    it.append(nm);
                    it.append(el('div', 'ac-dstrong', `${n || 0} 人工`));
                    if (label === 'その他' && Number(n) > 0) {
                        it.classList.add('ac-tappable');
                        it.append(el('span', 'ac-chevron', '▾'));
                        it.addEventListener('click', () => openMonthOtherSheet(d));
                    }
                    // 外注は「通常の応援」と「下請け応援」を分けて出す。
                    // 下請け請負は人数未把握が正常なので、人工の内訳には入れない。
                    if (label === '外注' && Number(n) > 0) {
                        it.append(el('div', 'ac-sub2',
                            `通常外注 ${d.sub_normal} 人工／下請け応援 ${d.sub_support || 0} 人工`));
                    }
                    list.append(it);
                }
                // 下請け請負は人工ではなく「現場日」で把握する(1現場が1日動いたら1現場日)。
                if (Number(d.sub_contract_site_days) > 0) {
                    const sc = el('div', 'ac-listitem ac-mrow');
                    const nm = el('div', 'ac-mrowname');
                    nm.append(el('span', 'ac-hc ac-hc-contract', '下請け請負'));
                    sc.append(nm);
                    sc.append(el('div', 'ac-dstrong', `${d.sub_contract_site_days} 現場日`));
                    sc.append(el('div', 'ac-sub2',
                        '現場を丸ごと協力会社へ渡しているため人数は把握していません。人工には含めず件数で数えます。'));
                    list.append(sc);
                }
                list.classList.add('ac-listfull');
                box.append(list);
                setTotal(`計 ${d.total} 人工`,
                    `自社 ${d.own_total} 人工／外注 ${d.sub} 人工`);

                box.append(el('div', 'ac-schedmeta',
                    `参考: この月に1日でも配置された社員は ${d.unique_employees} 人`
                    + `／配置のあった日は ${d.worked_days} 日`));
            }

            // ---------------- 人別 ----------------
            function drawEmployee(box, rows) {
                box.append(el('div', 'ac-schedmeta',
                    '社員ごとの延べ人工です。同じ日に何現場へ行っても1人工として数えます。'
                    + '名前を押すと、その人がどの日にどこへ行ったかを見られます。'));
                if (!rows.length) { setTotal('0 人'); box.append(el('div', 'ac-empty', 'この月の配置はありません')); return; }
                const max = Math.max(...rows.map((r) => Number(r.manday)));
                setTotal(`${rows.length} 人`,
                    `合計 ${rows.reduce((a, r) => a + Number(r.manday), 0)} 人工`);
                const list = el('div', 'ac-list ac-listfull');
                for (const r of rows) {
                    const tag = ROLE_LABELS[r.bucket] || ROLE_LABELS.craft;
                    const it = rankRow(r.name, r.manday, '人工', max, 'ac-fill-' + tag.key,
                        `おもな区分: ${tag.label}`);
                    it.classList.add('ac-tappable');
                    it.addEventListener('click', () => openMonthDetailSheet('employee', r));
                    list.append(it);
                }
                box.append(list);
            }

            // ---------------- 外注別 ----------------
            function drawCompany(box, rows) {
                box.append(el('div', 'ac-schedmeta',
                    '協力会社ごとの延べ人工です。下請け請負は人数を把握していないため人工には入れず、'
                    + '「○現場日」として別に数えます。会社名を押すと内訳を見られます。'));
                if (!rows.length) { setTotal('0 社'); box.append(el('div', 'ac-empty', 'この月の外注はありません')); return; }
                const max = Math.max(...rows.map((r) => Number(r.manday)), 1);
                const days = rows.reduce((a, r) => a + Number(r.contract_site_days), 0);
                setTotal(`${rows.length} 社`,
                    `合計 ${rows.reduce((a, r) => a + Number(r.manday), 0)} 人工`
                    + (days ? `／下請け請負 ${days} 現場日` : ''));
                const list = el('div', 'ac-list ac-listfull');
                for (const r of rows) {
                    const parts = [];
                    if (Number(r.manday_normal)) parts.push(`通常外注 ${r.manday_normal} 人工`);
                    if (Number(r.manday_support)) parts.push(`下請け応援 ${r.manday_support} 人工`);
                    if (Number(r.contract_site_days)) parts.push(`下請け請負 ${r.contract_site_days} 現場日`);
                    const it = rankRow(r.name, r.manday, '人工', max, 'ac-fill-sub-field',
                        parts.join('／') || null);
                    it.classList.add('ac-tappable');
                    it.addEventListener('click', () => openMonthDetailSheet('company', r));
                    list.append(it);
                }
                box.append(list);
            }

            // ---------------- 現場別 ----------------
            function drawSite(box, rows) {
                box.append(el('div', 'ac-schedmeta',
                    '現場ごとの延べ人工です。同じ人が1日に2現場へ行った場合は、時間の長さで'
                    + '現場へ振り分けます(1人の1日は現場をまたいで合計1人工。二重には数えません)。'));
                if (!rows.length) { setTotal('0 現場'); box.append(el('div', 'ac-empty', 'この月の配置はありません')); return; }
                const max = Math.max(...rows.map((r) => Number(r.total)), 1);
                setTotal(`${rows.length} 現場`,
                    `自社 ${rows.reduce((a, r) => a + Number(r.own), 0).toFixed(1)} 人工`
                    + `／外注 ${rows.reduce((a, r) => a + Number(r.sub), 0)} 人工`);
                const list = el('div', 'ac-list ac-listfull');
                for (const r of rows) {
                    const parts = [`自社 ${r.own} 人工`, `外注 ${r.sub} 人工`];
                    if (Number(r.contract_site_days)) parts.push(`下請け請負 ${r.contract_site_days} 現場日`);
                    const it = rankRow(r.name, r.total, '人工', max, 'ac-fill-own-field', parts.join('／'));
                    if (r.key !== null && r.key !== undefined) {
                        it.classList.add('ac-tappable');
                        it.addEventListener('click', () => openMonthDetailSheet('site', r));
                    }
                    list.append(it);
                }
                box.append(list);
            }
        }

        // 月間集計の内訳(人別・外注別・現場別で共通の入口)
        async function openMonthDetailSheet(kind, row) {
            let d = null;
            try {
                d = await rpc('assignment_get_month_detail', {
                    p_employee_code: me, p_year: state.year, p_month: state.month,
                    p_kind: kind, p_key: row.key,
                });
            } catch (e) { fail(e); return; }

            sheet(`${row.name}（${state.month}月）`, (box) => {
                const list = el('div', 'ac-list ac-listfull');
                if (kind === 'employee') {
                    box.append(el('div', 'ac-schedmeta',
                        `${row.manday} 人工。配置のあった日だけを並べています。`));
                    for (const r of d) {
                        const tag = ROLE_LABELS[r.bucket] || ROLE_LABELS.craft;
                        const it = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        nm.append(el('span', 'ac-rtag ac-role-' + tag.key, tag.label));
                        nm.append(el('span', 'ac-menutitle', labelDate(r.date)));
                        it.append(nm);
                        it.append(el('div', 'ac-sub2', r.sites || '(現場名なし)'));
                        list.append(it);
                    }
                } else if (kind === 'company') {
                    box.append(el('div', 'ac-schedmeta',
                        `${row.manday} 人工。どの日にどの現場へ何人入ったかです。`));
                    for (const r of d) {
                        const it = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const mi = WORK_MODES[r.work_mode] || WORK_MODES.normal;
                        if (mi.short) {
                            const b = el('span', 'ac-badge ac-subcbadge ' + mi.cls, mi.label);
                            b.style.background = mi.color;
                            b.style.borderColor = mi.color;
                            nm.append(b);
                        }
                        nm.append(el('span', 'ac-menutitle', labelDate(r.date)));
                        it.append(nm);
                        it.append(el('div', 'ac-sub2',
                            `${r.site}／${r.headcount === null ? '人数未把握' : r.headcount + '人'}`));
                        list.append(it);
                    }
                } else {
                    box.append(el('div', 'ac-schedmeta',
                        `自社 ${row.own} 人工／外注 ${row.sub} 人工／計 ${row.total} 人工。`));
                    box.append(el('div', 'ac-label', '区分ごとの自社人工'));
                    const bl = el('div', 'ac-list ac-listfull');
                    for (const b of (d.buckets || [])) {
                        const tag = ROLE_LABELS[b.bucket] || ROLE_LABELS.craft;
                        const it = el('div', 'ac-listitem ac-mrow');
                        const nm = el('div', 'ac-mrowname');
                        nm.append(el('span', 'ac-hc ac-hc-' + b.bucket, tag.label));
                        it.append(nm);
                        it.append(el('div', 'ac-dstrong', `${b.manday} 人工`));
                        bl.append(it);
                    }
                    if (!(d.buckets || []).length) bl.append(el('div', 'ac-empty', '自社の配置はありません'));
                    box.append(bl);
                    box.append(el('div', 'ac-label', '日別の推移'));
                    for (const r of (d.daily || [])) {
                        const it = el('div', 'ac-listitem ac-memrow');
                        it.append(el('div', 'ac-mrowname', labelDate(r.date)));
                        const parts = [`自社 ${r.own}`, `外注 ${r.sub}`];
                        if (Number(r.contract_sites)) parts.push(`下請け請負 ${r.contract_sites}現場`);
                        it.append(el('div', 'ac-sub2', parts.join('／')));
                        list.append(it);
                    }
                }
                if (!list.children.length) list.append(el('div', 'ac-empty', '内訳はありません'));
                box.append(list);
            }, null, { tall: true });
        }

        function openMonthOtherSheet(d) {
            sheet(`${state.year}年${state.month}月 その他の内訳`, (box) => {
                box.append(el('div', 'ac-schedmeta', '種別ごとの延べ人工です。'));
                const rows = d.other_breakdown || [];
                if (!rows.length) { box.append(el('div', 'ac-empty', '内訳はありません')); return; }
                const list = el('div', 'ac-list');
                for (const r of rows) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', r.label));
                    it.append(el('div', 'ac-sub2', `${r.count} 人工`));
                    list.append(it);
                }
                box.append(list);
            });
        }

        // 「その他」の内訳。種別名(研修・健康診断・ラーメン店…)ごとの人数を出す。
        // 種別は管理者が自由に追加できるので、ここは追加した名前がそのまま並ぶ。
        function openOtherBreakdown(h) {
            sheet('その他の内訳', (box) => {
                box.append(el('div', 'ac-schedmeta',
                    'その日ずっと現場以外の用事だった人を、種別ごとに分けています。'
                    + '現場作業と半々の人は職人・事務として数えており、ここには入りません。'));
                const rows = (h.other_breakdown || []);
                if (!rows.length) { box.append(el('div', 'ac-empty', '内訳はありません')); return; }
                const list = el('div', 'ac-list');
                for (const r of rows) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', r.label));
                    it.append(el('div', 'ac-sub2', `${r.count}人`));
                    list.append(it);
                }
                box.append(list);
                box.append(el('div', 'ac-schedmeta',
                    '種別は「⋯ → カレンダー設定」から追加できます(管理者のみ)。'
                    + '追加した種別に「その他」の枠を付けると、ここへ名前で出ます。'));
            });
        }

        function openDayMenuSheet() {
            sheet(`${labelDate(state.selected)} の操作`, (box, api) => {
                // 2026-09-01 権限仕様: コピー・履歴・LINE共有は社員誰でも使える。
                // 一斉通知と予実照合は影響範囲が大きいので管理者のみに残す。
                const items = [
                    ['別の日からコピー', '前日に限らず、配置がある日から選べます（1現場だけ／複数）', () => { api.close(); openCopySheet(); }],
                    ['LINE共有用のテキスト', '全体LINEへ貼り付ける文面を作ります', () => { api.close(); openLineSheet(); }],
                    ['この日の変更履歴', '誰が・いつ・何を変えたか（社員も見られます）', () => { api.close(); openHistorySheet(); }],
                ];
                if (state.isAdmin) {
                    items.splice(1, 0, ['未確認の人へ再通知', '通知済みでまだ確認していない人だけに送ります', async () => {
                        api.close();
                        try {
                            const r = await rpc('assignment_notify_unconfirmed', { p_employee_code: me, p_date: state.selected });
                            toast(`${r.renotified}名へ再通知しました`);
                        } catch (e) { fail(e); }
                    }]);
                    items.push(['勤怠(日報)と予実照合', '予定と実際の日報を突き合わせます', async () => {
                        api.close();
                        try {
                            const r = await rpc('assignment_reconcile_attendance', { p_employee_code: me, p_date: state.selected });
                            toast(`一致${r.matched} / 現場違い${r.mismatched} / 日報なし${r.absent}`);
                            await loadDay(); render();
                        } catch (e) { fail(e); }
                    }]);
                }
                for (const [title, desc, fn] of items) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', title));
                    it.append(el('div', 'ac-sub2', desc));
                    it.addEventListener('click', fn);
                    box.append(it);
                }
            });
        }

        // -----------------------------------------------------------
        // 社員チップを押したときの操作メニュー。
        // 「表示だけに見える」という実機の指摘への対応で、操作をここへ集約する。
        // 配置メンバー一覧。1人直すたびにカレンダーまで戻ると、隣の人を続けて
        // 直すのに毎回カレンダー→現場→社員と辿り直すことになる。役割を変えたあとは
        // 必ずこの一覧へ戻し、スマホで上から順に直していけるようにする。
        let memberSheet = null;
        function openMemberListSheet(scheduleId) {
            if (memberSheet && memberSheet.alive && memberSheet.scheduleId === scheduleId) {
                memberSheet.redraw();
                return memberSheet.api;
            }
            let ref = null;
            const api = sheet('配置メンバー', (box, a) => {
                function redraw() {
                    // 一覧の中のスクロール位置も保つ(下の方の人を直したのに先頭へ戻らない)
                    const keep = a.scroll ? a.scroll.scrollTop : 0;
                    box.innerHTML = '';
                    const s = (state.day_data.schedules || []).find((x) => x.id === scheduleId);
                    if (!s) { box.append(el('div', 'ac-empty', 'この配置は削除されました')); return; }
                    a.setTitle(s.label + ' の配置メンバー');
                    const mi = modeInfo(s);
                    box.append(el('div', 'ac-schedmeta',
                        labelDate(state.selected) + '／' + s.category_name
                        + (mi.short ? '／' + mi.label : '')
                        + '　名前を押すと、その人の当日の役割・職長・移動を変えられます。'
                        + '変更しても、この一覧に戻ります。'));
                    const list = el('div', 'ac-list');
                    for (const m of s.members) {
                        const it = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const tag = memberRoleTag(m);
                        nm.append(el('span', 'ac-rtag ac-role-' + tag.key, tag.label));
                        nm.append(el('span', 'ac-menutitle', m.name || '(不明)'));
                        if (isLeaderRole(m.role)) nm.append(el('span', 'ac-badge ac-leadbadge', '職長'));
                        it.append(nm);
                        if (m.member_type === 'employee') it.append(el('div', 'ac-sub2', dayRoleText(m)));
                        if (state.canEdit && m.member_type === 'employee') {
                            it.classList.add('ac-tappable');
                            it.append(el('span', 'ac-chevron', '▾'));
                            it.addEventListener('click', () => openMemberActionSheet(m, s, ref));
                        }
                        list.append(it);
                    }
                    if (!s.members.length) list.append(el('div', 'ac-empty', 'まだ誰も配置されていません'));
                    box.append(list);
                    if (a.scroll) a.scroll.scrollTop = keep;
                }
                memberSheet = { scheduleId, api: null, alive: true, redraw };
                const origClose = a.close;
                a.close = () => { memberSheet.alive = false; origClose(); };
                redraw();
            });
            memberSheet.api = api;
            ref = () => openMemberListSheet(scheduleId);
            return api;
        }

        function openMemberActionSheet(member, fromSchedule, returnTo) {
            const back = () => { if (returnTo) returnTo(); };
            sheet(member.name, (box, api) => {
                box.append(el('div', 'ac-schedmeta', fromSchedule.label + '／' + (member.time_label || '終日')));
                // 連絡先は全社員に見せる(電話したいだけの人が編集権限を持つ必要はない)。
                // 配置を変える操作は従来どおり編集権限のある人だけに出す。
                const items = [
                    ['連絡先を見る', '電話番号を確認して、そのまま電話できます',
                        () => { api.close(); openContactSheet(member, returnTo); }],
                ];
                const editItems = [
                    ['当日の役割を変える', dayRoleText(member),
                        () => { api.close(); openDayRoleSheet(member, fromSchedule, returnTo); }],
                    ['基本役割を確認する', 'ふだんの役割（' + baseRoleLabel(member) + '）を見る／変える',
                        () => { api.close(); openBaseRoleInfoSheet(member, returnTo); }],
                    ['配置メンバー一覧を見る', 'この現場の全員を並べて、続けて直せます',
                        () => { api.close(); back(); }],
                    ['別の現場へ移す', 'この日の他の現場へ移します',
                        () => { api.close(); openMoveSheet(member, fromSchedule); }],
                    ['時間を変える', member.time_label || '終日',
                        () => { api.close(); openEntrySheet(fromSchedule); }],
                    [isLeaderRole(member.role) ? '職長を解除する' : 'この人を職長にする',
                        isLeaderRole(member.role) ? '現在この現場の職長です' : 'この現場の職長にします',
                        async () => { api.close(); await toggleLeader(member, fromSchedule); back(); }],
                    ['運搬を追加する', '同じ人を運搬にも入れます(兼務できます)',
                        () => { api.close(); openEntrySheet(fromSchedule); }],
                ];
                if (state.canEdit && member.member_type === 'employee') items.push(...editItems);
                const list = el('div', 'ac-list');
                for (const [title, desc, fn] of items) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', title));
                    if (desc) it.append(el('div', 'ac-sub2', desc));
                    it.addEventListener('click', fn);
                    list.append(it);
                }
                box.append(list);
            });
        }

        // 名前を押したときの連絡先。電話番号は社員マスター(employee_profiles)と
        // 外注マスター(subcontractor_workers)の既存データを読むだけで、ここでは持たない。
        function openContactSheet(member, returnTo) {
            sheet(member.name, async (box) => {
                box.append(el('div', 'ac-schedmeta', '連絡先'));
                const wrap = el('div', 'ac-contact');
                box.append(wrap);
                let c = null;
                try {
                    c = await rpc('assignment_get_member_contact',
                        { p_employee_code: me, p_member_id: member.member_id });
                } catch (e) {
                    wrap.append(el('div', 'ac-schedmeta', '連絡先を読み込めませんでした'));
                    return;
                }
                const line = (k, v) => {
                    const r = el('div', 'ac-contactrow');
                    r.append(el('div', 'ac-contactkey', k), el('div', 'ac-contactval', v));
                    wrap.append(r);
                };
                line('氏名', c.name || member.name);
                if (c.company_name) line('会社', c.company_name);
                const roleLabel = (ROLE_LABELS[c.base_role] || {}).label;
                if (roleLabel) line('区分', roleLabel);
                if (c.assignment_kind === 'haul') line('この配置', '運搬');

                if (c.has_phone) {
                    line('電話番号', c.phone);
                    // スマホではそのまま発信画面へ進む
                    const a = el('a', 'ac-btn ac-primary ac-callbtn', '📞 電話する');
                    a.href = 'tel:' + String(c.phone).replace(/[^0-9+]/g, '');
                    a.rel = 'nofollow';
                    wrap.append(a);
                } else {
                    const w = el('div', 'ac-nophone', '電話番号未登録');
                    wrap.append(w);
                    wrap.append(el('div', 'ac-schedmeta',
                        '社員ポータルの「社員一覧 → 社員を選択 → 編集」で登録すると、ここに出ます。'));
                }

                // 外注は会社まとめのことがあり、作業員が複数登録されている場合がある
                for (const w of (c.workers || [])) {
                    const r = el('div', 'ac-contactrow');
                    r.append(el('div', 'ac-contactkey', w.name || '作業員'));
                    const v = el('div', 'ac-contactval');
                    if (w.has_phone) {
                        const a2 = el('a', 'ac-calllink', w.phone);
                        a2.href = 'tel:' + String(w.phone).replace(/[^0-9+]/g, '');
                        v.append(a2);
                    } else {
                        v.append(el('span', 'ac-nophone-inline', '電話番号未登録'));
                    }
                    r.append(v);
                    wrap.append(r);
                }
                if (returnTo) {
                    const b = el('button', 'ac-btn', '戻る');
                    b.addEventListener('click', returnTo);
                    box.append(b);
                }
            });
        }

        // 社員マスターの基本役割(通常時)。当日の役割とは別物なので必ず別の言葉で書く。
        function baseRoleLabel(m) {
            const r = ROLE_LABELS[m.base_role];
            if (!r) return '未設定';
            return r.label + (m.base_role_set === false ? '（自動判定）' : '');
        }

        // 「基本役割(通常時)」と「その日だけの役割」を並べて見せる。
        // どちらを触っているのか分からなくなる事故を防ぐため、必ず両方を出す。
        function openBaseRoleInfoSheet(member, returnTo) {
            sheet(member.name + ' の役割', (box, api) => {
                const rows = [
                    ['基本役割（通常時）', baseRoleLabel(member),
                        'ふだんの役割です。配置したときの当日役割の初期値になります。'
                        + '社員マスターの設定なので、変えると翌日以降もこの役割になります。'],
                    ['この日の役割', (ROLE_LABELS[member.row_role || member.day_role] || ROLE_LABELS.craft).label
                        + (member.headcount_role ? '（この日だけ変更済み）' : '（基本役割・種別のとおり）'),
                        'この日・この配置だけの扱いです。社員マスターは変わりません。'],
                ];
                for (const [label, value, desc] of rows) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-label', label));
                    it.append(el('div', 'ac-dstrong', value));
                    it.append(el('div', 'ac-sub2', desc));
                    box.append(it);
                }
                if (state.isAdmin) {
                    const b = el('button', 'ac-btn ac-primary', '基本役割を変える（社員マスター）');
                    b.style.width = '100%';
                    b.style.marginTop = '8px';
                    b.addEventListener('click', () => {
                        api.close();
                        // 統合先(社員ポータル)が社員編集への入口を渡していればそちらへ。
                        // 無ければカレンダー内の基本役割一覧を、その社員で絞って開く。
                        if (typeof ctx.onOpenEmployee === 'function') ctx.onOpenEmployee(member.employee_code);
                        else openBaseRoleSheet(member.name);
                    });
                    box.append(b);
                    box.append(el('div', 'ac-schedmeta',
                        '社員ポータルの「社員一覧 → 社員を選択 → 編集 → 基本役割（通常時）」からも同じ設定を変えられます。'));
                } else {
                    box.append(el('div', 'ac-schedmeta', '基本役割の変更は管理者のみです。'));
                }
                const back = el('button', 'ac-btn', '配置メンバー一覧へ戻る');
                back.style.width = '100%';
                back.style.marginTop = '6px';
                back.addEventListener('click', () => { api.close(); if (returnTo) returnTo(); });
                box.append(back);
            });
        }

        function dayRoleText(m) {
            if (!m.headcount_role) {
                return '種別から自動（いまは'
                    + (ROLE_LABELS[m.row_role || m.day_role] || ROLE_LABELS.craft).label + '）';
            }
            if (m.headcount_role === 'other') {
                return 'その他（' + (m.headcount_role_label || '内訳なし') + '）';
            }
            return (ROLE_LABELS[m.headcount_role] || ROLE_LABELS.craft).label + '（この日だけ）';
        }

        // その日・その配置だけの役割を決める。社員マスターは書き換えない。
        function openDayRoleSheet(member, fromSchedule, returnTo) {
            sheet(member.name + ' の当日の役割', (box, api) => {
                box.append(el('div', 'ac-schedmeta',
                    'この日・この現場だけの役割です。社員マスターの区分は変わらないので、'
                    + '翌日はいつもどおりに戻ります。保存すると配置メンバー一覧へ戻るので、'
                    + '続けて隣の人を直せます。'));
                const auto = (ROLE_LABELS[member.row_role || member.day_role] || ROLE_LABELS.craft).label;
                const choices = [
                    ['', '自動（種別のとおり）', '配置を作るときに選んだ種別から決めます（いまは' + auto + '）'],
                    ['craft', '職人', '現場作業として数えます'],
                    ['office', '事務', '事務仕事として数えます'],
                    ['sales', '営業', '営業として数えます'],
                    ['doba', '土場', '土場作業として数えます'],
                    ['haul', '運搬', '運搬として数えます'],
                ];
                const list = el('div', 'ac-list');
                for (const [val, label, desc] of choices) {
                    const it = el('div', 'ac-listitem' + ((member.headcount_role || '') === val ? ' ac-on' : ''));
                    it.append(el('div', 'ac-menutitle', label));
                    it.append(el('div', 'ac-sub2', desc));
                    it.addEventListener('click', async () => {
                        api.close();
                        await saveDayRole(member, fromSchedule, val, null, returnTo);
                    });
                    list.append(it);
                }
                box.append(list);

                // 「その他」は何のその他かまで決めないと後から分からないので、
                // 選べる名前を並べて選ばせる(種別マスターの「その他」枠がそのまま候補)。
                box.append(el('div', 'ac-label', 'その他（内訳を選ぶ）'));
                const others = (state.categories || []).filter((c) => c.headcount_group === 'other');
                const tokens = el('div', 'ac-tokens');
                for (const c of others) {
                    const on = member.headcount_role === 'other' && member.headcount_role_label === c.name;
                    const t = el('button', 'ac-token' + (on ? ' ac-on' : ''), c.name);
                    t.addEventListener('click', async () => {
                        api.close();
                        await saveDayRole(member, fromSchedule, 'other', c.name, returnTo);
                    });
                    tokens.append(t);
                }
                if (!others.length) {
                    tokens.append(el('div', 'ac-schedmeta', '「その他」の種別がまだありません。'));
                }
                box.append(tokens);

                // 一覧に無い業務はその場で書ける。種別を足すほどでもない単発の用事
                // (急な立会い等)のために、設定画面へ行かずに済ませられるようにする。
                const freeRow = el('div', 'ac-cattop');
                const free = el('input', 'ac-input');
                free.placeholder = 'その他の内容を書く（例: ラーメン店）';
                if (member.headcount_role === 'other') free.value = member.headcount_role_label || '';
                const freeBtn = el('button', 'ac-btn ac-sm ac-primary', '保存');
                freeBtn.addEventListener('click', async () => {
                    const v = free.value.trim();
                    if (!v) { toast('内容を入力してください'); return; }
                    api.close();
                    await saveDayRole(member, fromSchedule, 'other', v, returnTo);
                });
                freeRow.append(free, freeBtn);
                box.append(freeRow);
                box.append(el('div', 'ac-schedmeta',
                    '毎月くり返す業務は「⋯ → カレンダー設定 → 種別・カテゴリー管理」で種別として'
                    + '追加し、集計グループを「その他」にすると、上の候補にも月集計の内訳にも出ます(管理者のみ)。'));
            });
        }

        // 役割の保存。既存の保存RPCへ、その配置のメンバーをそのまま渡し直す。
        // 保存後はカレンダーへ戻さず、呼び出し元(配置メンバー一覧)へ戻す。
        async function saveDayRole(member, fromSchedule, role, label, returnTo) {
            const members = (fromSchedule.members || []).map((x) => memberToPayload(x,
                x.member_id === member.member_id
                    ? { headcount_role: role, headcount_role_label: role === 'other' ? (label || '') : '' }
                    : {}));
            try {
                await saveScheduleWithMembers(fromSchedule, members, {});
                toast(role ? '当日の役割を変えました' : '種別のとおりに戻しました');
            } catch (e) { fail(e); }
            if (returnTo) returnTo();
        }

        // 画面が持っているメンバー表示用のデータを、保存RPCが受け取る形へ戻す。
        // 車両マスターは社員ポータルが持つ共通マスター(vehicles)。カレンダーは読むだけで、
        // 独自の車両情報を持たない。登録・編集は社員ポータルの「車両マスター管理」で行う。
        let vehicleCache = null;
        // 2026-09-07: トラックマスターで追加・停止・再開した直後に、運搬の車両選択へ即反映する(画面を開き直さなくてよい)。
        document.addEventListener('jinshou:vehicles-changed', () => { vehicleCache = null; });
        async function loadVehicles() {
            if (vehicleCache) return vehicleCache;
            vehicleCache = await rpc('portal_list_vehicles',
                { p_employee_code: me, p_include_inactive: false }) || [];
            return vehicleCache;
        }
        function vehicleShort(m) {
            // 一覧では詰め込まない。呼称だけ出し、ナンバーは詳細で見せる。
            if (!m || !m.vehicle_id) return '';
            return m.vehicle_name || '車両';
        }

        // 運搬で使う車両を選ぶ行。社員の運搬からも外注の運搬からも同じものを使う
        // (同じUIを2か所に書かない)。選択肢は社員ポータルの車両マスターそのもので、
        // ここでは増やせない。target は社員メンバーでも協力会社の行でもよい。
        function vehicleRow(target, onChange) {
            const trow = el('div', 'ac-mrow ac-vehiclerow');
            const sel = el('select', 'ac-input');
            sel.append(el('option', '', '車両を選ぶ'));
            sel.firstChild.value = '';
            for (const t of (vehicleCache || [])) {
                const o = el('option', '', t.label + (t.ownership === 'lease' ? '（リース）' : ''));
                o.value = String(t.id);
                if (String(target.vehicle_id || '') === String(t.id)) o.selected = true;
                sel.append(o);
            }
            // リースはその日のナンバーを入れられるようにする(自社は固定なので出さない)
            const plate = el('input', 'ac-input');
            plate.type = 'text';
            plate.placeholder = 'その日のナンバー（例: 徳島100 う 9999）';
            plate.value = target.vehicle_plate || '';
            const syncPlate = () => {
                const t = (vehicleCache || []).find((x) => String(x.id) === String(target.vehicle_id));
                plate.style.display = (t && t.ownership === 'lease') ? '' : 'none';
                if (!(t && t.ownership === 'lease')) { target.vehicle_plate = ''; plate.value = ''; }
            };
            sel.addEventListener('change', () => {
                target.vehicle_id = sel.value || '';
                syncPlate();
                if (onChange) onChange();
            });
            plate.addEventListener('change', () => { target.vehicle_plate = plate.value; });
            syncPlate();
            trow.append(el('div', 'ac-mrowname', '使用車両'), sel, plate);
            return trow;
        }

        function memberToPayload(x, patch) {
            let base;
            if (x.member_type === 'employee') {
                base = {
                    member_type: 'employee', employee_code: x.employee_code,
                    role: x.role || '', meeting_time: x.meeting_time || '',
                    start_time: x.start_time || '', end_time: x.end_time || '',
                    assignment_kind: x.assignment_kind || 'work',
                    headcount_role: x.headcount_role || '',
                    headcount_role_label: x.headcount_role_label || '',
                    // 運搬で使う車両。人数には入らない情報。
                    vehicle_id: x.vehicle_id || '',
                    vehicle_plate: x.vehicle_plate || '',
                };
            } else if (x.member_type === 'subcontractor_company') {
                base = {
                    member_type: 'subcontractor_company',
                    subcontractor_company_id: x.subcontractor_company_id,
                    // 下請け請負の「人数未把握」(null)を 1人 に化けさせない
                    headcount: (x.headcount === null || x.headcount === undefined) ? null : x.headcount,
                    // 下請け応援・請負では協力会社の行に職長が付くことがあるので落とさない
                    role: x.role || '',
                    assignment_kind: x.assignment_kind || 'work',
                    headcount_role: x.headcount_role || '',
                    start_time: x.start_time || '',
                    end_time: x.end_time || '',
                    // 外注の運搬で使う車両(社員と同じ扱い)
                    vehicle_id: x.vehicle_id || '',
                    vehicle_plate: x.vehicle_plate || '',
                    // 2026-09-15追加: 運搬(haul)の人が、同じ会社の「仕事」人数に
                    // 既に含まれている兼務かどうか。会社名+人数タイプでの二重計上を防ぐ。
                    haul_concurrent_with_work: !!x.haul_concurrent_with_work,
                    workers: (x.workers || []).map((w) => ({
                        subcontractor_worker_id: w.subcontractor_worker_id || null,
                        name: w.name || '', phone: w.phone || '',
                    })),
                };
            } else {
                base = {
                    member_type: 'subcontractor', subcontractor_worker_id: x.subcontractor_worker_id,
                    role: x.role || '', assignment_kind: x.assignment_kind || 'work',
                };
            }
            return Object.assign(base, patch || {});
        }

        // 現場の内容はそのままに、メンバーだけ入れ替えて保存する共通処理。
        async function saveScheduleWithMembers(s, members, extra) {
            await rpc('assignment_save_schedule', Object.assign({
                p_employee_code: me, p_schedule_id: s.id, p_date: state.selected,
                p_site_id: s.site_id, p_category_id: s.category_id, p_title: s.title || null,
                p_start_time: s.start_time || null, p_end_time: s.end_time || null,
                p_meeting_time: s.meeting_time || null, p_note: s.note || null,
                p_important_note: s.important_note || null,
                p_members: members, p_status: s.status,
            }, extra || {}));
            await Promise.all([loadMonth(), loadDay()]);
            render();
        }

        // 職長の付け外し。編集画面を開かずにここからも切り替えられるようにする。
        async function toggleLeader(member, fromSchedule) {
            const on = !isLeaderRole(member.role);
            const members = (fromSchedule.members || []).map((x) => memberToPayload(x,
                x.member_id === member.member_id ? { role: on ? LEADER_ROLE : '' } : {}));
            try {
                // 職長を決めたら「職長未定」の印は外す
                await saveScheduleWithMembers(fromSchedule, members, on ? { p_leader_undecided: false } : {});
                toast(on ? member.name + ' を職長にしました' : '職長を解除しました');
            } catch (e) { fail(e); }
        }

        // 職長を決める / 今は決められない(職長未定)を選ぶ
        function openLeaderSheet(s) {
            sheet(s.label + ' の職長', (box, api) => {
                box.append(el('div', 'ac-schedmeta',
                    '職長を選ぶか、今は決められない場合は「職長未定」にしてください。'
                    + '未定にすると警告は出なくなり、あとから決め直せます。'));
                // 下請け応援・下請け請負は自社社員が入らないので、社員だけを候補に
                // すると職長を1人も選べない。協力会社の行も候補に含める。
                const subMode = modeOf(s) !== 'normal';
                const emps = (s.members || []).filter((m) => (m.assignment_kind || 'work') !== 'haul'
                    && (m.member_type === 'employee' || subMode));
                const list = el('div', 'ac-list');
                for (const m of emps) {
                    const it = el('div', 'ac-listitem' + (isLeaderRole(m.role) ? ' ac-on' : ''));
                    it.append(el('div', 'ac-menutitle', m.name));
                    it.append(el('div', 'ac-sub2', isLeaderRole(m.role) ? '現在の職長' : 'この人を職長にする'));
                    it.addEventListener('click', async () => { api.close(); await toggleLeader(m, s); });
                    list.append(it);
                }
                if (!emps.length) {
                    list.append(el('div', 'ac-empty', 'この現場にはまだ誰も入っていません。'));
                }
                box.append(list);

                const und = el('button', 'ac-btn' + (s.leader_undecided ? ' ac-primary' : ''),
                    s.leader_undecided ? '職長未定のまま' : '職長未定にする（いまは決められない）');
                und.style.width = '100%';
                und.addEventListener('click', async () => {
                    api.close();
                    const members = (s.members || []).map((x) => memberToPayload(x,
                        isLeaderRole(x.role) ? { role: '' } : {}));
                    try {
                        await saveScheduleWithMembers(s, members, { p_leader_undecided: true });
                        toast('職長未定にしました');
                    } catch (e) { fail(e); }
                });
                box.append(und);
                if (s.leader_undecided) {
                    const clear = el('button', 'ac-btn', '未定をやめる（また警告を出す）');
                    clear.style.width = '100%';
                    clear.style.marginTop = '6px';
                    clear.addEventListener('click', async () => {
                        api.close();
                        try {
                            await saveScheduleWithMembers(s, (s.members || []).map((x) => memberToPayload(x, {})),
                                { p_leader_undecided: false });
                            toast('未定をやめました');
                        } catch (e) { fail(e); }
                    });
                    box.append(clear);
                }
            });
        }

        // 「この人を別の現場へ移す」(同じ日の中での移動)
        // -----------------------------------------------------------
        function openMoveSheet(member, fromSchedule) {
            sheet(`${member.name} を移す`, (box, api) => {
                box.append(el('div', 'ac-schedmeta', `現在: ${fromSchedule.label}`));
                const others = (state.day_data.schedules || []).filter((x) => x.id !== fromSchedule.id);
                if (!others.length) {
                    box.append(el('div', 'ac-empty', 'この日には他の配置がありません。先に移動先の現場を登録してください。'));
                } else {
                    box.append(el('div', 'ac-label', '移動先を選ぶ'));
                    const list = el('div', 'ac-list');
                    list.style.maxHeight = 'none';
                    for (const t of others) {
                        const it = el('div', 'ac-listitem');
                        const nm = el('div', null, t.label);
                        nm.style.borderLeft = `5px solid ${t.color || '#1a73e8'}`;
                        nm.style.paddingLeft = '6px';
                        nm.style.fontWeight = '700';
                        it.append(nm);
                        it.append(el('div', 'ac-sub2',
                            `${t.category_name}${t.meeting_time ? ' ／ 集合 ' + t.meeting_time : ''} ／ ${t.members.length}名`));
                        it.addEventListener('click', async () => {
                            try {
                                const r = await rpc('assignment_move_member', {
                                    p_employee_code: me, p_member_id: member.member_id,
                                    p_to_schedule_id: t.id, p_reason: null,
                                });
                                api.close();
                                toast(`${r.name} ${r.from_label} → ${r.to_label}`
                                    + (r.renotified ? `（本人へ再通知しました）` : ''));
                                await Promise.all([loadMonth(), loadDay()]);
                                render();
                            } catch (e) { fail(e); }
                        });
                        list.append(it);
                    }
                    box.append(list);
                }

                const off = el('div', 'ac-field');
                off.style.marginTop = '10px';
                const remove = sheetBtn(`${member.name} をこの現場から外す`, async () => {
                    const ok = await confirmSheet(`${member.name} を ${fromSchedule.label} から外します。`, '外す', true);
                    if (!ok) return;
                    const rest = fromSchedule.members
                        .filter((x) => x.member_id !== member.member_id)
                        .map((x) => (x.member_type === 'employee'
                            ? { member_type: 'employee', employee_code: x.employee_code, role: x.role || '', meeting_time: x.meeting_time || '' }
                            : { member_type: 'subcontractor', subcontractor_worker_id: x.subcontractor_worker_id }));
                    try {
                        const r = await rpc('assignment_save_schedule', {
                            p_employee_code: me, p_schedule_id: fromSchedule.id, p_date: state.selected,
                            p_site_id: fromSchedule.site_id, p_category_id: fromSchedule.category_id,
                            p_title: fromSchedule.title || null,
                            p_start_time: fromSchedule.start_time || null, p_end_time: fromSchedule.end_time || null,
                            p_meeting_time: fromSchedule.meeting_time || null, p_note: fromSchedule.note || null,
                            p_members: rest, p_status: fromSchedule.status,
                        });
                        api.close();
                        toast(`${member.name} を外しました` + (r.renotified ? '（本人へ通知しました）' : ''));
                        await Promise.all([loadMonth(), loadDay()]);
                        render();
                    } catch (e) { fail(e); }
                }, 'ac-danger');
                remove.style.width = '100%';
                off.append(remove);
                box.append(off);
            });
        }

        // -----------------------------------------------------------
        // 社員向け「自分の予定」
        // -----------------------------------------------------------
        function renderMine(container) {
            if (!state.mine.length) {
                container.append(el('div', 'ac-empty', 'これから先の配置はまだありません'));
                return;
            }
            const t = todayJST();
            const tomorrow = addDays(t, 1);
            const sorted = state.mine.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
            for (const row of sorted) {
                if (row.date < t) continue;
                const isNext = row.date === t || row.date === tomorrow;
                const card = el('div', 'ac-mycard' + (isNext ? ' ac-next' : ''));
                card.style.borderLeftColor = row.color || '#12213f';
                card.append(el('div', 'ac-mydate',
                    `${labelDate(row.date)}${row.date === t ? '（今日）' : row.date === tomorrow ? '（明日）' : ''}`));
                card.append(el('div', 'ac-mysite', row.label));
                if (row.meeting_time) {
                    const mt = el('div', 'ac-mymeet', '集合 ');
                    mt.append(el('b', null, row.meeting_time));
                    card.append(mt);
                }
                if (row.role) card.append(el('div', 'ac-myrow', `役割: ${row.role}`));
                if (row.members) card.append(el('div', 'ac-myrow', `メンバー(${row.member_count}人): ${row.members}`));
                if (row.prime_contractor) card.append(el('div', 'ac-myrow', `元請: ${row.prime_contractor}`));
                if (row.note) card.append(el('div', 'ac-myrow', `備考: ${row.note}`));
                if (row.important_note) {
                    const imp = el('div', 'ac-important');
                    imp.append(el('div', 'ac-importanthead', '重要連絡・持ち物'));
                    imp.append(el('div', null, row.important_note));
                    card.append(imp);
                }

                const b = el('button', 'ac-confirmbtn' + (row.notification_status === 'confirmed' ? ' ac-done' : ''),
                    row.notification_status === 'confirmed'
                        ? '✓ 確認済み'
                        : (row.important_note ? '重要連絡もあわせて確認しました' : '確認しました'));
                if (row.notification_status !== 'confirmed') {
                    b.addEventListener('click', async () => {
                        b.disabled = true;
                        try {
                            await rpc('assignment_confirm_my_assignment', { p_employee_code: me, p_member_id: row.member_id });
                            row.notification_status = 'confirmed';
                            toast('確認しました');
                            render();
                        } catch (e) { b.disabled = false; fail(e); }
                    });
                }
                card.append(b);
                container.append(card);
            }
        }

        // -----------------------------------------------------------
        // シートの共通部分
        // -----------------------------------------------------------
        // opts.tall: 一覧を何行も見比べたいシート(月間集計など)を、内容量に関わらず
        // 最初から画面の高さいっぱいで開く。内容でシート高が決まると、実機では
        // 2〜3行しか見えず切り替えて比べられない(実機指摘 2026-09-03)。
        function sheet(title, buildBody, footerButtons, opts) {
            const back = el('div', 'ac-sheet');
            const body = el('div', 'ac-sheetbody'
                + (opts && opts.tall ? ' ac-tall' : '')
                + (opts && opts.full ? ' ac-full' : ''));
            const head = el('div', 'ac-sheethead');
            const h = el('h3', null, title);
            const close = el('button', 'ac-hbtn ac-icon', '✕');
            const scroll = el('div', 'ac-sheetscroll');
            head.append(h, close);
            body.append(head, scroll);
            if (footerButtons && footerButtons.length) {
                const foot = el('div', 'ac-sheetfoot');
                for (const b of footerButtons) foot.append(b);
                body.append(foot);
            }
            back.append(body);
            const api = {
                close() { back.remove(); },
                setTitle(t) { h.textContent = t; },
                scroll,
            };
            close.addEventListener('click', api.close);
            back.addEventListener('click', (ev) => { if (ev.target === back) api.close(); });
            buildBody(scroll, api);
            root.append(back);
            return api;
        }
        function sheetBtn(label, onClick, extra) {
            const b = el('button', 'ac-btn' + (extra ? ' ' + extra : ''), label);
            b.addEventListener('click', onClick);
            return b;
        }

        // ブラウザ標準の confirm() はPWAだと「localhost では次のように表示されています」の
        // ような出所表示付きのダイアログになり、業務アプリの画面としては読みにくい。
        // 見た目と文言を自分で制御できるよう、モジュール内のシートで確認を取る。
        function confirmSheet(message, okLabel, danger) {
            return new Promise((resolve) => {
                let done = false;
                const finish = (v) => { if (!done) { done = true; resolve(v); } };
                const api = sheet('確認', (box) => {
                    const p = el('div', null, message);
                    p.style.fontSize = '14px';
                    p.style.lineHeight = '1.7';
                    p.style.whiteSpace = 'pre-wrap';
                    p.style.padding = '4px 2px 10px';
                    box.append(p);
                }, [
                    sheetBtn('キャンセル', () => { finish(false); api.close(); }),
                    sheetBtn(okLabel || 'OK', () => { finish(true); api.close(); }, danger ? 'ac-danger' : 'ac-primary'),
                ]);
                // 背景タップや✕で閉じられた場合もキャンセル扱いにする
                const origClose = api.close;
                api.close = () => { finish(false); origClose(); };
            });
        }

        // -----------------------------------------------------------
        // 日付ジャンプ(1ヶ月ずつスワイプさせない)
        // -----------------------------------------------------------
        function openJumpSheet() {
            sheet('日付を指定して移動', (box, api) => {
                const f = el('div', 'ac-field');
                f.append(el('div', 'ac-label', '年月日を直接指定'));
                const input = el('input', 'ac-input');
                input.type = 'date';
                input.value = state.selected;
                f.append(input);
                box.append(f);

                const go = el('div', 'ac-field');
                go.append(sheetBtn('この日へ移動', () => {
                    if (!input.value) return;
                    api.close();
                    jumpTo(input.value);
                }, 'ac-primary'));
                box.append(go);

                const yf = el('div', 'ac-field');
                yf.append(el('div', 'ac-label', '年を選ぶ(過去の履歴もそのまま開けます)'));
                const years = el('div', 'ac-tokens');
                const nowY = Number(todayJST().slice(0, 4));
                for (let y = nowY - 8; y <= nowY + 2; y += 1) {
                    const t = el('button', 'ac-token' + (y === state.year ? ' ac-on' : ''), `${y}`);
                    t.addEventListener('click', () => {
                        state.year = y; api.close(); syncSelectedToMonth();
                        Promise.all([loadMonth(), loadDay()]).then(render);
                    });
                    years.append(t);
                }
                yf.append(years);
                box.append(yf);

                const mf = el('div', 'ac-field');
                mf.append(el('div', 'ac-label', '月を選ぶ'));
                const months = el('div', 'ac-tokens');
                for (let m = 1; m <= 12; m += 1) {
                    const t = el('button', 'ac-token' + (m === state.month ? ' ac-on' : ''), `${m}月`);
                    t.addEventListener('click', () => {
                        state.month = m; api.close(); syncSelectedToMonth();
                        Promise.all([loadMonth(), loadDay()]).then(render);
                    });
                    months.append(t);
                }
                mf.append(months);
                box.append(mf);
            });
        }

        // -----------------------------------------------------------
        // 検索
        // -----------------------------------------------------------
        function openSearchSheet() {
            sheet('検索', (box, api) => {
                const input = el('input', 'ac-input');
                input.placeholder = '社員名・外注名・現場名・元請・種別・備考';
                box.append(input);
                const hint = el('div', 'ac-schedmeta', '数年前の履歴もそのまま検索できます。');
                box.append(hint);
                const results = el('div');
                box.append(results);

                let timer = null;
                async function run() {
                    const q = input.value.trim();
                    results.innerHTML = '';
                    if (!q) return;
                    try {
                        const r = await rpc('assignment_search', { p_employee_code: me, p_query: q, p_limit: 200 });
                        hint.textContent = `${r.total}件`;
                        if (!r.rows.length) { results.append(el('div', 'ac-empty', '該当なし')); return; }
                        for (const row of r.rows) {
                            const item = el('div', 'ac-result');
                            item.append(el('div', 'ac-rdate', `${row.date}（${DOW_JP[dowOf(row.date)]}）`));
                            const lbl = el('div', 'ac-rlabel', row.label);
                            lbl.style.borderLeft = `5px solid ${row.color || '#1a73e8'}`;
                            lbl.style.paddingLeft = '5px';
                            item.append(lbl);
                            item.append(el('div', 'ac-rmem', `${row.category_name}${row.members ? ' ／ ' + row.members : ''}`));
                            item.addEventListener('click', () => { api.close(); jumpTo(row.date); });
                            results.append(item);
                        }
                    } catch (e) { fail(e); }
                }
                input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 250); });
                setTimeout(() => input.focus(), 60);
            });
        }

        // -----------------------------------------------------------
        // メモ(2026-09-14追加): 現場・社員を指定しない一言メモ。
        // 「配置を追加」フォーム自体はすでに現場なしでも登録できる作りだが、
        // 現場検索・種別選択・社員選択が並ぶため、一言メモには手数が多すぎるという
        // 指摘への対応。ここでは文字を打つだけで登録できるようにする。
        // 保存先は配置と同じ assignment_schedules(is_memo=trueの行)で、
        // 新しい表は作らない。
        // -----------------------------------------------------------
        // 2026-12-01 現場から「メモを書いたあとに時間を足したくて『編集する』を押すと、現場の配置の
        // 画面に飛んでしまい、メモを書き直せない」との指摘。既存のメモを渡すと、同じ画面で
        // 内容を書き直せる(保存先は同じ行の上書きで、新しいメモは増えない)。
        function openMemoSheet(existing) {
            // 開いた時点の日付で保存する(裏で画面が動いても別の日へ入れない)。
            // 書き直すときはそのメモ自身の日付を使う。
            const memoDate = (existing && existing.date) || state.selected;
            const draft = { title: existing ? String(existing.title || existing.label || '') : '' };
            let inputEl = null;
            async function save() {
                const title = (draft.title || '').trim();
                if (!title) { toast('メモの内容を入力してください'); if (inputEl) inputEl.focus(); return; }
                // 種別は必須項目のため、メモ専用に会社共通の「その他」種別を使う。
                // (種別そのものはメモの見た目には使わない。表示はis_memoで専用色にする)
                // 書き直すときは、もとのメモの種別・状態をそのまま残す。
                const fallbackCat = state.categories.find((c) => c.code === 'other_work')
                    || state.categories[state.categories.length - 1] || state.categories[0] || {};
                if (writeBusy) return;
                writeBusy = true;
                try {
                    await rpc('assignment_save_schedule', {
                        p_employee_code: me, p_schedule_id: existing ? existing.id : null, p_date: memoDate,
                        p_site_id: null, p_category_id: existing ? existing.category_id : fallbackCat.id,
                        p_title: title,
                        p_start_time: existing ? (existing.start_time || null) : null,
                        p_end_time: existing ? (existing.end_time || null) : null,
                        p_meeting_time: existing ? (existing.meeting_time || null) : null,
                        p_note: existing ? (existing.note || null) : null,
                        p_important_note: existing ? (existing.important_note || null) : null,
                        p_members: existing ? null : [],
                        p_status: existing ? (existing.status || 'draft') : 'draft', p_is_memo: true,
                    });
                    await Promise.all([loadMonth(), loadDay()]);
                    render();
                    api.close();
                    toast(existing ? 'メモを書き直しました' : 'メモを登録しました');
                } catch (e) { fail(e); } finally { writeBusy = false; }
            }
            const api = sheet(
                existing ? `${labelDate(memoDate)} のメモを書き直す` : `${labelDate(state.selected)} のメモ`,
                (box) => {
                    box.append(el('div', 'ac-schedmeta',
                        '現場・社員を指定しない一言メモです。カレンダー上は専用の色で常に先頭に出ます。'));
                    const titleField = el('div', 'ac-field');
                    titleField.append(el('div', 'ac-label', 'メモの内容'));
                    inputEl = el('input', 'ac-input');
                    inputEl.placeholder = '例: スカイトピア労基 13:30';
                    inputEl.value = draft.title;
                    inputEl.addEventListener('input', () => { draft.title = inputEl.value; });
                    inputEl.addEventListener('keydown', (ev) => {
                        if (ev.key === 'Enter') { ev.preventDefault(); save(); }
                    });
                    titleField.append(inputEl);
                    box.append(titleField);
                    setTimeout(() => inputEl.focus(), 60);
                },
                [sheetBtn(existing ? '保存' : '登録', save, 'ac-primary')],
            );
        }

        // -----------------------------------------------------------
        // 配置の登録・編集(連続高速入力)
        // -----------------------------------------------------------
        async function openEntrySheet(existing) {
            // シートを開こうとした時点の日付を先に控える(下の通信を待つ間に画面が動くことがある)。
            const sheetDate = state.selected;
            await loadEmployees();
            let sites = [];
            try { sites = await rpc('search_sites', { p_query: '', p_employee_code: me }); } catch (e) { fail(e); }

            const draft = {
                date: sheetDate,
                schedule_id: existing ? existing.id : null,
                site_id: existing ? existing.site_id : null,
                site_name: existing ? (existing.site_name || existing.label) : null,
                title: existing && !existing.site_id ? existing.title : '',
                // 現場がない予定(ゴルフ・打合せなど)の県外と都道府県(旅費に反映する、2026-10-30)
                out_flag: false, out_pref: '', out_had: false,
                category_id: existing ? existing.category_id
                    : (state.categories.find((c) => c.code === 'work') || state.categories[0] || {}).id,
                start_time: existing ? (existing.start_time || '') : '',
                end_time: existing ? (existing.end_time || '') : '',
                meeting_time: existing ? (existing.meeting_time || '') : '',
                note: existing ? (existing.note || '') : '',
                important_note: existing ? (existing.important_note || '') : '',
                work_mode: existing ? modeOf(existing) : 'normal',
                members: existing
                    ? existing.members.filter((m) => m.member_type === 'employee').map((m) => ({
                        member_type: 'employee', employee_code: m.employee_code, name: m.name,
                        role: m.role || '', meeting_time: m.meeting_time || '',
                        start_time: m.start_time || '', end_time: m.end_time || '',
                        assignment_kind: m.assignment_kind || 'work',
                        // 運搬で使う車両。ここで落とすと、編集して保存し直しただけで
                        // 登録済みの車両が消える(2026-09-06 に判明)。
                        vehicle_id: m.vehicle_id || '',
                        vehicle_plate: m.vehicle_plate || '',
                        vehicle_name: m.vehicle_name || '',
                    }))
                    : [],
                // 外注は「会社 + 人数」が基本。作業員名(workers)は任意。
                subs: existing
                    ? existing.members.filter((m) => m.member_type === 'subcontractor_company').map((m) => ({
                        member_type: 'subcontractor_company',
                        subcontractor_company_id: m.subcontractor_company_id,
                        company_name: m.company_name,
                        short_name: m.company_short_name,
                        // null は「下請け請負で人数未把握」。1人に化けさせない。
                        headcount: (m.headcount === null || m.headcount === undefined)
                            ? null : m.headcount,
                        assignment_kind: m.assignment_kind || 'work',
                        headcount_role: m.headcount_role || '',
                        start_time: m.start_time || '',
                        end_time: m.end_time || '',
                        // 外注が運搬でトラックに乗る場合の車両。DBは以前から持っているが
                        // 画面側が拾っていなかった(2026-09-06 に判明)。
                        vehicle_id: m.vehicle_id || '',
                        vehicle_plate: m.vehicle_plate || '',
                        vehicle_name: m.vehicle_name || '',
                        haul_concurrent_with_work: !!m.haul_concurrent_with_work,
                        workers: (m.workers || []).map((w) => ({
                            subcontractor_worker_id: w.subcontractor_worker_id || null,
                            name: w.name || '', phone: w.phone || '',
                        })),
                    }))
                    : [],
            };
            let savedCount = 0;

            const api = sheet(
                `${labelDate(draft.date)} の配置を${existing ? '編集' : '登録'}`,
                (box) => buildEntryForm(box, draft, sites),
                [
                    sheetBtn('登録して次の現場へ', async () => {
                        if (await saveDraft(draft)) {
                            savedCount += 1;
                            // 日付と種別は保ったまま、現場とメンバーだけ空にする。
                            // 翌日の配置は「現場を変えて同じ操作を繰り返す」ため、これが最短経路になる。
                            draft.schedule_id = null; draft.site_id = null; draft.site_name = null;
                            draft.title = ''; draft.members = []; draft.subs = [];
                            draft.out_flag = false; draft.out_pref = ''; draft.out_had = false; draft.out_loaded = false;
                            draft.meeting_time = ''; draft.note = '';
                            api.setTitle(`${labelDate(draft.date)} の配置を登録（${savedCount}件登録済み）`);
                            api.scroll.innerHTML = '';
                            buildEntryForm(api.scroll, draft, sites);
                            api.scroll.scrollTop = 0;
                        }
                    }, 'ac-primary'),
                    sheetBtn('登録して閉じる', async () => {
                        if (await saveDraft(draft)) api.close();
                    }),
                ],
            );
        }

        function buildEntryForm(box, draft, sites) {
            // 登録済みの予定を開いたとき、県外の印を取り直して入力欄に反映する(取れなければ空のまま)
            if (draft.schedule_id && !draft.out_loaded) {
                draft.out_loaded = true;
                rpc('assignment_get_out_info', { p_employee_code: me, p_schedule_id: draft.schedule_id }).then((r) => {
                    const o = Array.isArray(r) ? r[0] : r;
                    if (o && o.is_out_of_prefecture) { draft.out_flag = true; draft.out_had = true; draft.out_pref = o.out_prefecture || ''; syncOut(); }
                }).catch(() => {});
            }
            // 1) 現場(検索して選ぶ。フリーテキスト入力はしない)
            const siteField = el('div', 'ac-field');
            siteField.append(el('div', 'ac-label', '現場（現場マスターから選ぶ）'));
            const picked = el('div', 'ac-picked');
            const siteSearch = el('input', 'ac-input');
            siteSearch.placeholder = '現場名で絞り込み';
            const siteList = el('div', 'ac-list');

            // 現場ごとに決まっている種別(社長運転手の現場を選んだら、種別が自動で「運転手」になる)。登録済みの予定の種別は勝手に変えない。
            const SITE_DEFAULT_CATEGORY_CODE = { '社長運転手': 'driver' };
            function applySiteDefaultCategory(siteName) {
                if (draft.schedule_id) return;
                const code = SITE_DEFAULT_CATEGORY_CODE[siteName];
                const idx = code ? state.categories.findIndex((c) => c.code === code) : -1;
                if (idx < 0) return;
                draft.category_id = state.categories[idx].id;
                const tokens = cats.querySelectorAll('.ac-token');
                tokens.forEach((x, i) => x.classList.toggle('ac-on', i === idx));
                if (tokens[idx] && tokens[idx].scrollIntoView) tokens[idx].scrollIntoView({ block: 'nearest', inline: 'center' });
            }
            function renderSitePick() {
                picked.innerHTML = '';
                if (typeof syncOut === 'function') syncOut();
                if (draft.site_id) {
                    picked.append(el('span', null, draft.site_name));
                    const clear = el('button', 'ac-btn ac-sm', '変更');
                    clear.addEventListener('click', () => { draft.site_id = null; draft.site_name = null; renderSitePick(); });
                    picked.append(el('div', 'ac-spacer'), clear);
                    picked.style.display = 'flex';
                    siteSearch.style.display = 'none';
                    siteList.style.display = 'none';
                } else {
                    picked.style.display = 'none';
                    siteSearch.style.display = 'block';
                    siteList.style.display = 'block';
                    renderSiteList();
                }
            }
            function renderSiteList() {
                const q = siteSearch.value.trim();
                siteList.innerHTML = '';
                const filtered = sites.filter((s) => !q || s.site_name.includes(q)).slice(0, 60);
                for (const s of filtered) {
                    const it = el('div', 'ac-listitem', s.site_name);
                    if (s.recently_used) it.append(el('span', 'ac-sublabel', '最近'));
                    it.addEventListener('click', () => { draft.site_id = s.id; draft.site_name = s.site_name; applySiteDefaultCategory(s.site_name); renderSitePick(); });
                    siteList.append(it);
                }
                if (!filtered.length) siteList.append(el('div', 'ac-empty', '該当する現場がありません（現場マスターへの追加が必要です）'));
            }
            siteSearch.addEventListener('input', renderSiteList);
            siteField.append(picked, siteSearch, siteList);

            // 現場を伴わない予定(会議・休み等)のためのタイトル
            const titleField = el('div', 'ac-field');
            titleField.append(el('div', 'ac-label', '現場がない予定の名前（会議・休み・車検など）'));
            const titleInput = el('input', 'ac-input');
            titleInput.value = draft.title || '';
            titleInput.placeholder = '現場を選んだ場合は空のままで構いません';
            titleInput.addEventListener('input', () => { draft.title = titleInput.value; });
            titleField.append(titleInput);

            // 現場がない予定の県外(ゴルフ・打合せ・出張など)。チェックして都道府県を選ぶと旅費の対象になる。前のりは予定名の先頭に付ける。
            const outField = el('div', 'ac-field');
            const outRow = el('label', 'ac-checkrow');
            const outChk = el('input'); outChk.type = 'checkbox'; outChk.checked = !!draft.out_flag;
            outRow.append(outChk, el('span', null, ' 県外（旅費の対象にする）'));
            outField.append(el('div', 'ac-sub2', '出勤扱いにならない種別（ゴルフ・打ち合わせ・出張など）で、現場を選ばずに登録すると、旅費だけになります。仕事・常傭などの種別は出勤扱いのため、旅費にはなりません（旅費は日報で数えます）。'));
            const outPrefWrap = el('div', 'ac-field');
            outPrefWrap.append(el('div', 'ac-label', '県外の都道府県'));
            const outPref = el('select', 'ac-input');
            const prefs = ['北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県'];
            const prefNone = el('option', null, '県を選んでください（必須）'); prefNone.value = '';
            outPref.append(prefNone, ...prefs.map((n) => { const o = el('option', null, n); o.value = n; return o; }));
            outPref.value = draft.out_pref || '';
            const prior = el('label', 'ac-checkrow');
            const priorChk = el('input'); priorChk.type = 'checkbox'; priorChk.checked = /^前のり/.test(draft.title || '');
            prior.append(priorChk, el('span', null, ' 前のり（予定の名前の先頭に「前のり」を付けます）'));
            outPrefWrap.append(outPref, prior);
            outField.append(outRow, outPrefWrap);
            function syncOut() {
                outField.style.display = canMarkOut(draft) ? '' : 'none';
                // 「現場外(県外)」は県外が決まっている。外せないようにして、県を必ず選ばせる。
                const fixedOut = !!draft.site_id && draft.site_name === '現場外(県外)';
                if (fixedOut) draft.out_flag = true;
                outChk.disabled = fixedOut;
                outChk.checked = !!draft.out_flag;
                if (draft.out_pref) outPref.value = draft.out_pref;
                outPrefWrap.style.display = outChk.checked ? '' : 'none';
                titleInput.placeholder = draft.site_id && canMarkOut(draft) && draft.out_flag
                    ? '県外の場合は、何をしに行くかを入力（必須）' : '現場を選んだ場合は空のままで構いません';
            }
            outChk.addEventListener('change', () => { draft.out_flag = outChk.checked; if (outChk.checked) draft.out_pref = outPref.value; syncOut(); });
            outPref.addEventListener('change', () => { draft.out_pref = outPref.value; });
            priorChk.addEventListener('change', () => {
                const bare = (draft.title || '').replace(/^前のり[\s　]*/, '');
                draft.title = priorChk.checked ? ('前のり ' + bare).trim() : bare;
                titleInput.value = draft.title;
            });
            titleInput.addEventListener('input', () => { priorChk.checked = /^前のり/.test(draft.title || ''); });
            if (draft.out_flag && !draft.out_pref) draft.out_pref = outPref.value;
            syncOut();

            // 2) 種別
            const catField = el('div', 'ac-field');
            const catLabel = el('div', 'ac-label ac-labelrow');
            catLabel.append(el('span', null, '種別（色）'));
            // 「種別はどこから追加するのか」が分からない、という指摘への対応。
            // 実際に種別を選ぶこの場所からも設定画面へ行けるようにする。
            //
            // 2026-09-01: 管理者だけに出す。種別は会社全体で共有するマスターで、
            // 更新は assignment_upsert_category が require_assignment_admin で弾いている。
            // それまでは一般社員にもこのリンクが見えており、開いて操作してから
            // 権限エラーになる状態だった(データは守られていたが、押せる場所に
            // 押せない操作を置かない。⚙カレンダー設定と同じ扱いに揃える)。
            if (state.isAdmin) {
                const catEdit = el('button', 'ac-linkbtn', '種別を追加・編集');
                catEdit.addEventListener('click', openCategorySheet);
                catLabel.append(catEdit);
            }
            catField.append(catLabel);
            const cats = el('div', 'ac-tokens ac-onerow');
            for (const c of state.categories) {
                const t = el('button', 'ac-token ac-cat' + (c.id === draft.category_id ? ' ac-on' : ''), c.name);
                t.style.borderLeftColor = c.color;
                t.addEventListener('click', () => {
                    draft.category_id = c.id;
                    cats.querySelectorAll('.ac-token').forEach((x) => x.classList.remove('ac-on'));
                    t.classList.add('ac-on');
                });
                cats.append(t);
            }
            catField.append(cats);

            // 3) メンバー(社員マスターからタップで複数選択)
            const memField = el('div', 'ac-field');
            const memLabel = el('div', 'ac-label ac-labelrow');
            memLabel.append(el('span', null, '社員（タップで選択／もう一度タップで解除）'));
            const memCount = el('span', 'ac-selcount', '0人');
            memLabel.append(memCount);
            memField.append(memLabel);
            // 社員が30名を超えると、トークンだけで画面9行ぶんになり、
            // その下の外注入力まで毎回スクロールすることになる。
            // 絞り込みを付け、選択済みは常に先頭へ出して、指の移動を減らす。
            const memFilter = el('input', 'ac-input');
            memFilter.placeholder = '社員名で絞り込み';
            const memTokens = el('div', 'ac-tokens');
            function renderMembers() {
                memTokens.innerHTML = '';
                const q = memFilter.value.trim();
                const selected = [];
                const rest = [];
                // 運搬は別枠で管理するので、ここでは現場作業(work)だけを見る。
                // 同じ人が運搬と作業を兼務できるようにするための区別。
                const isWork = (m) => m.member_type === 'employee' && (m.assignment_kind || 'work') === 'work';
                for (const e of state.employees) {
                    const on = draft.members.some((m) => isWork(m) && m.employee_code === e.employee_code);
                    if (on) selected.push(e);
                    else if (!q || e.employee_name.includes(q) || e.employee_code.includes(q)) rest.push(e);
                }
                memCount.textContent = `${selected.length}人`;
                for (const e of selected.concat(rest)) {
                    const on = draft.members.some((m) => isWork(m) && m.employee_code === e.employee_code);
                    const t = el('button', 'ac-token' + (on ? ' ac-on' : ''), e.employee_name);
                    t.addEventListener('click', () => {
                        const i = draft.members.findIndex((m) => isWork(m) && m.employee_code === e.employee_code);
                        if (i >= 0) draft.members.splice(i, 1);
                        else draft.members.push({
                            member_type: 'employee', employee_code: e.employee_code, name: e.employee_name,
                            role: '', meeting_time: '', start_time: '', end_time: '', assignment_kind: 'work',
                        });
                        renderMembers(); renderDetailRows();
                    });
                    memTokens.append(t);
                }
                if (!selected.length && !rest.length) {
                    memTokens.append(el('div', 'ac-schedmeta', '該当する社員がいません'));
                    if (q) {
                        // 2026-09-15: 外注(下の枠)は名前を自由入力で追加できるが、自社の社員は
                        // 社員マスターから選ぶだけで、この場で新規作成することはできない仕様。
                        // 未登録の新入社員を探して見つからない状態で終わると「追加できない」と
                        // 誤解される(実例: 光市郎さんが森長拓也さんを探して見つからなかった)ため、
                        // 先に社員名簿へ登録が必要であることをその場で案内する。
                        memTokens.append(el('div', 'ac-schedmeta',
                            '新しく入った社員がここに出ない場合は、まず「社員名簿」の「＋ 新入社員を登録する」で登録してください。登録すると、ここに選択肢として出てきます。'));
                    }
                }
            }
            memFilter.addEventListener('input', renderMembers);
            memField.append(memFilter);
            memField.append(memTokens);
            renderMembers();

            // 外注は「協力会社を選ぶ → 人数を入れる」で完了する。
            // 実運用では作業員の個人名まで入力しないため、名前は任意扱いにしている。
            const subField = el('div', 'ac-field');
            const subHead = el('div', 'ac-label', '外注（協力会社と人数）');
            subField.append(subHead);
            const subPicked = el('div');
            const addCoBtn = el('button', 'ac-btn', '＋ 協力会社を追加');
            addCoBtn.addEventListener('click', openCompanyPicker);

            function renderSubPicked() {
                subPicked.innerHTML = '';
                for (const sub of draft.subs) {
                    const card = el('div', 'ac-subcard');

                    const top = el('div', 'ac-subtop');
                    // 2026-09-16: 同じ会社が「仕事」「運搬」で2枚のカードに分かれる場合、
                    // 会社名だけだと見分けが付かず、意図と違うカードを操作してしまう事故が
                    // 実際に起きた。運搬カードだけ分かるように役割を添える。
                    const nameSuffix = (sub.assignment_kind || 'work') === 'haul' ? '（運搬）' : '';
                    top.append(el('div', 'ac-subname', sub.company_name + nameSuffix));
                    const remove = el('button', 'ac-del', '✕');
                    remove.title = 'この協力会社を外す';
                    remove.addEventListener('click', () => {
                        draft.subs.splice(draft.subs.indexOf(sub), 1);
                        renderSubPicked();
                    });
                    top.append(el('div', 'ac-spacer'), remove);
                    card.append(top);

                    // 人数(この数字が人工集計の正。作業員名の件数ではない)。
                    // 下請け請負のときだけ「未把握」にできる。何人入っているかを
                    // 自社が知らないのが普通なので、1人と偽らずそのまま残す。
                    const contractMode = draft.work_mode === 'sub_contract';
                    const cnt = el('div', 'ac-subcount');
                    const headLabel = () => (sub.headcount === null || sub.headcount === undefined)
                        ? '未把握' : `${sub.headcount}人`;
                    const minus = el('button', 'ac-step', '−');
                    const num = el('span', 'ac-stepnum', headLabel());
                    const plus = el('button', 'ac-step', '＋');
                    minus.addEventListener('click', () => {
                        const cur = sub.headcount;
                        if (contractMode && (cur === null || cur === undefined || cur <= 1)) sub.headcount = null;
                        else sub.headcount = Math.max(1, (cur || 1) - 1);
                        num.textContent = headLabel();
                    });
                    plus.addEventListener('click', () => {
                        sub.headcount = Math.min(99, (sub.headcount || 0) + 1);
                        num.textContent = headLabel();
                    });
                    cnt.append(el('span', 'ac-steplabel', '人数'), minus, num, plus);
                    card.append(cnt);

                    // 通常は会社と人数だけで登録できる。役割・時間帯は「詳細設定」の中。
                    // 毎回開かなくていいように、既定(終日・外注作業)なら閉じたまま出す。
                    const detail = el('div', 'ac-subdetail');
                    const isDefault = (sub.assignment_kind || 'work') === 'work'
                        && !sub.start_time && !sub.end_time;
                    detail.style.display = isDefault ? 'none' : '';
                    const moreBtn = el('button', 'ac-btn ac-sm ac-submore',
                        isDefault ? '詳細設定（役割・時間帯）▾' : '詳細設定 ▴');
                    moreBtn.addEventListener('click', () => {
                        const open = detail.style.display === 'none';
                        detail.style.display = open ? '' : 'none';
                        moreBtn.textContent = open ? '詳細設定 ▴' : '詳細設定（役割・時間帯）▾';
                    });
                    const summary = el('div', 'ac-subsummary');
                    const syncSummary = () => {
                        // 運搬のときはどの車両かまで出す。詳細設定を開かないと分からない状態だと、
                        // 一覧を見ただけでは「どのトラックに乗るのか」が読み取れない。
                        const v = (vehicleCache || []).find((x) => String(x.id) === String(sub.vehicle_id || ''));
                        summary.textContent = `${subSlotLabel(sub, draft)} ／ ${subRoleLabel(sub)}`
                            + (v ? ` ／ 🚚${v.label}` : '');
                    };
                    syncSummary();
                    card.append(summary, moreBtn, detail);

                    // 役割
                    detail.append(el('div', 'ac-label', '役割'));
                    const roleRow = el('div', 'ac-tokens');
                    // 役割を「運搬」にしたら、その場で車両を選べるようにする。
                    // 以前は下の運搬欄まで行かないと選べず、しかもそこは社員しか選べなかったため、
                    // 外注がトラックに乗る日にどの車両か指定できなかった(2026-09-06 実機指摘)。
                    const subVehicle = el('div');
                    function drawSubVehicle() {
                        subVehicle.innerHTML = '';
                        if ((sub.assignment_kind || 'work') !== 'haul') {
                            sub.vehicle_id = ''; sub.vehicle_plate = ''; sub.haul_concurrent_with_work = false;
                            return;
                        }
                        subVehicle.append(vehicleRow(sub, () => { syncSummary(); renderHaulRows(); }));
                        // 2026-09-15追加(Shota実例指摘): 会社名+人数タイプの運搬は、
                        // 「仕事の人数に含まれる人が兼務で運転しているだけ」なのか
                        // 「運搬専属の別の人」なのかをシステムでは判別できない。
                        // ここで選んでもらい、兼務なら人数を二重に数えない。
                        const concurRow = el('div', 'ac-mrow ac-haulconcur');
                        const concurLabel = el('label', 'ac-checklabel');
                        const concurCheck = el('input');
                        concurCheck.type = 'checkbox';
                        concurCheck.checked = !!sub.haul_concurrent_with_work;
                        concurCheck.addEventListener('change', () => {
                            sub.haul_concurrent_with_work = concurCheck.checked;
                        });
                        concurLabel.append(concurCheck,
                            el('span', null, '仕事の人数に含まれている人が運転している(兼務・追加人数なし)'));
                        concurRow.append(concurLabel);
                        subVehicle.append(concurRow);
                    }
                    for (const r of SUB_ROLES) {
                        const t = el('button', 'ac-token'
                            + ((sub.assignment_kind || 'work') === r.kind ? ' ac-on' : ''), r.label);
                        t.addEventListener('click', () => {
                            sub.assignment_kind = r.kind;
                            sub.headcount_role = r.role || '';
                            roleRow.querySelectorAll('.ac-token').forEach((x) => x.classList.remove('ac-on'));
                            t.classList.add('ac-on');
                            syncSummary();
                            drawSubVehicle();
                            renderHaulRows();
                        });
                        roleRow.append(t);
                    }
                    detail.append(roleRow, subVehicle);
                    drawSubVehicle();

                    // 時間帯
                    detail.append(el('div', 'ac-label', '時間帯'));
                    const slotRow = el('div', 'ac-tokens');
                    const timeRow = el('div', 'ac-subtimes');
                    const stIn = el('input', 'ac-input ac-timeinput');
                    stIn.type = 'time'; stIn.value = sub.start_time || '';
                    const enIn = el('input', 'ac-input ac-timeinput');
                    enIn.type = 'time'; enIn.value = sub.end_time || '';
                    stIn.addEventListener('change', () => {
                        sub.start_time = stIn.value; syncSlotTokens(); syncSummary();
                    });
                    enIn.addEventListener('change', () => {
                        sub.end_time = enIn.value; syncSlotTokens(); syncSummary();
                    });
                    timeRow.append(el('span', 'ac-steplabel', '開始'), stIn,
                        el('span', 'ac-steplabel', '終了'), enIn);
                    function syncSlotTokens() {
                        const cur = slotOf(sub, draft);
                        slotRow.querySelectorAll('.ac-token').forEach((x) => {
                            x.classList.toggle('ac-on', x.dataset.slot === cur);
                        });
                        timeRow.style.display = cur === 'custom' ? '' : 'none';
                    }
                    for (const sl of SUB_SLOTS) {
                        const t = el('button', 'ac-token', sl.label);
                        t.dataset.slot = sl.key;
                        t.addEventListener('click', () => {
                            if (sl.key === 'custom') {
                                if (!sub.start_time && !sub.end_time) {
                                    const am = slotTimes('am', draft);
                                    sub.start_time = am.start_time;
                                    sub.end_time = am.end_time;
                                }
                            } else {
                                const tt = slotTimes(sl.key, draft);
                                sub.start_time = tt.start_time;
                                sub.end_time = tt.end_time;
                            }
                            stIn.value = sub.start_time || '';
                            enIn.value = sub.end_time || '';
                            syncSlotTokens();
                            syncSummary();
                        });
                        slotRow.append(t);
                    }
                    detail.append(slotRow, timeRow);
                    syncSlotTokens();
                    if (contractMode) {
                        const unk = el('button', 'ac-btn ac-sm', '人数は未把握にする');
                        unk.title = '下請け請負は人数を把握していなくて構いません。人工には数えず「現場日」で数えます。';
                        unk.addEventListener('click', () => {
                            sub.headcount = null;
                            num.textContent = headLabel();
                        });
                        card.append(unk);
                    }

                    // 作業員名(任意)
                    const wrapW = el('div', 'ac-subworkers');
                    function renderWorkers() {
                        wrapW.innerHTML = '';
                        for (const w of sub.workers) {
                            const chip = el('span', 'ac-mem ac-sub', w.name || '(名前なし)');
                            const x = el('button', 'ac-del', '✕');
                            x.addEventListener('click', () => {
                                sub.workers.splice(sub.workers.indexOf(w), 1);
                                renderWorkers();
                            });
                            chip.append(x);
                            wrapW.append(chip);
                        }
                        const addW = el('button', 'ac-btn ac-sm', '＋ 名前を追加（任意）');
                        addW.addEventListener('click', () => openWorkerPicker(sub, renderWorkers));
                        wrapW.append(addW);
                    }
                    renderWorkers();
                    card.append(wrapW);

                    subPicked.append(card);
                }
                if (!draft.subs.length) {
                    subPicked.append(el('div', 'ac-schedmeta',
                        '外注が入る場合だけ追加してください。会社と人数だけで登録できます。'));
                }
            }

            // 協力会社の選択
            function openCompanyPicker() {
                sheet('協力会社を選ぶ', async (box, api) => {
                    box.append(el('div', 'ac-empty', '読み込み中...'));
                    try {
                        const rows = await rpc('assignment_list_subcontractor_companies', { p_employee_code: me });
                        box.innerHTML = '';
                        if (!rows.length) {
                            box.append(el('div', 'ac-empty', '協力会社が登録されていません（外注会社マスターへの登録が必要です）'));
                            return;
                        }
                        const list = el('div', 'ac-list');
                        list.style.maxHeight = 'none';
                        // 同じ会社でも「午前は作業・午後は運搬」のように分けて入れるため、
                        // すでに入っている会社も選べるままにする(重複ではなく別の行として扱う)。
                        for (const co of rows) {
                            const already = draft.subs.filter((x) => x.subcontractor_company_id === co.id).length;
                            const it = el('div', 'ac-listitem');
                            it.append(el('div', 'ac-menutitle', co.company_name));
                            it.append(el('div', 'ac-sub2', already
                                ? `この現場に ${already}行 入っています ／ 時間帯や役割を分けて追加できます`
                                : `月表示では「${co.label}3」のように出ます${co.recently_used ? ' ／ 最近使用' : ''}`));
                            it.addEventListener('click', () => {
                                draft.subs.push({
                                    member_type: 'subcontractor_company',
                                    subcontractor_company_id: co.id,
                                    company_name: co.company_name,
                                    short_name: co.short_name,
                                    headcount: 1,
                                    // 既定は今までどおり「終日・外注作業」。詳細設定を開いたときだけ変える。
                                    assignment_kind: 'work',
                                    headcount_role: '',
                                    start_time: '',
                                    end_time: '',
                                    workers: [],
                                });
                                api.close();
                                renderSubPicked();
                            });
                            list.append(it);
                        }
                        box.append(list);
                    } catch (e) { box.innerHTML = ''; fail(e); }
                });
            }

            // 作業員名(任意)。マスター登録済みは選択、未登録はその場で入力。
            function openWorkerPicker(sub, onDone) {
                sheet(`${sub.company_name} の作業員名（任意）`, async (box, api) => {
                    box.append(el('div', 'ac-schedmeta',
                        '名前は分かる場合だけで構いません。人数は上で入力した数が正になります。'));

                    box.append(el('div', 'ac-label', 'マスターに登録済みの作業員から選ぶ'));
                    const list = el('div', 'ac-list');
                    box.append(list);
                    try {
                        const rows = await rpc('search_subcontractor_workers', { p_query: '' });
                        const mine = rows.filter((w) => w.subcontractor_company_id === sub.subcontractor_company_id);
                        if (!mine.length) {
                            list.append(el('div', 'ac-empty', 'この会社の作業員はマスターに登録されていません'));
                        }
                        for (const w of mine) {
                            if (sub.workers.some((x) => x.subcontractor_worker_id === w.id)) continue;
                            const it = el('div', 'ac-listitem', w.worker_name);
                            it.addEventListener('click', () => {
                                sub.workers.push({ subcontractor_worker_id: w.id, name: w.worker_name, phone: '' });
                                api.close(); onDone();
                            });
                            list.append(it);
                        }
                    } catch (e) { fail(e); }

                    box.append(el('div', 'ac-label', 'マスターに無い人をその場で入力'));
                    const nameIn = el('input', 'ac-input');
                    nameIn.placeholder = '氏名';
                    const phoneIn = el('input', 'ac-input');
                    phoneIn.type = 'tel';
                    phoneIn.placeholder = '電話番号（任意）';
                    const addBtn = sheetBtn('この名前を追加', () => {
                        const nm = nameIn.value.trim();
                        if (!nm) { toast('氏名を入力してください'); return; }
                        sub.workers.push({ subcontractor_worker_id: null, name: nm, phone: phoneIn.value.trim() });
                        api.close(); onDone();
                    }, 'ac-primary');
                    addBtn.style.width = '100%';
                    box.append(nameIn, phoneIn, addBtn);
                });
            }

            subField.append(subPicked, addCoBtn);
            renderSubPicked();

            // 4) 時間・備考
            const timeField = el('div', 'ac-field');
            timeField.append(el('div', 'ac-label', '集合 / 開始 / 終了'));
            const timeRow = el('div', 'ac-row');
            const meetIn = timeInput(draft.meeting_time, (v) => { draft.meeting_time = v; });
            const startIn = timeInput(draft.start_time, (v) => { draft.start_time = v; });
            const endIn = timeInput(draft.end_time, (v) => { draft.end_time = v; });
            timeRow.append(meetIn, startIn, endIn);
            timeField.append(timeRow);

            const noteField = el('div', 'ac-field');
            noteField.append(el('div', 'ac-label', '備考'));
            const noteIn = el('textarea', 'ac-input');
            noteIn.rows = 2;
            noteIn.value = draft.note || '';
            noteIn.addEventListener('input', () => { draft.note = noteIn.value; });
            noteField.append(noteIn);

            // 備考とは別に「必ず読んでほしい連絡」を持たせる。
            // 社員側では確認ボタンの直前に強調表示され、押した時点で既読が記録される。
            const impField = el('div', 'ac-field');
            impField.append(el('div', 'ac-label', '重要連絡・持ち物（本人の確認を取りたいこと）'));
            const impIn = el('textarea', 'ac-input ac-importantinput');
            impIn.rows = 2;
            impIn.placeholder = '例: フルハーネスと資格証を必ず持参';
            impIn.value = draft.important_note || '';
            impIn.addEventListener('input', () => { draft.important_note = impIn.value; });
            impField.append(impIn);
            impField.append(el('div', 'ac-schedmeta',
                '入力すると、社員の画面で赤く表示され、「確認しました」を押した時刻が記録されます。'));

            // 5) メンバーごとの役割・集合時間(必要なときだけ触る)
            const detailField = el('div', 'ac-field');
            detailField.append(el('div', 'ac-label', '社員ごとの時間・役割（必要な人だけ）'));
            const detailRows = el('div');
            detailField.append(detailRows);
            detailField.append(el('div', 'ac-schedmeta',
                '時間を入れなければ「終日」（現場の時間があればその時間）になります。'
                + '午前だけ／午後だけの人がいる場合に開いてください。'));

            // その社員の時間を1行で表す。未入力なら「終日」。
            function memberTimeText(m) {
                if (m.start_time || m.end_time) return `${m.start_time || ''}〜${m.end_time || ''}`;
                if (draft.start_time || draft.end_time) return `現場と同じ（${draft.start_time || ''}〜${draft.end_time || ''}）`;
                return '終日';
            }

            function openMemberTimeSheet(m, onDone) {
                sheet(`${m.name} の時間`, (box, api) => {
                    box.append(el('div', 'ac-schedmeta',
                        '入力しなければ終日として扱います。'
                        + '同じ日に別の現場へ入る場合は、時間を入れておくと重複を正しく判定できます。'));
                    const f = el('div', 'ac-field');
                    f.append(el('div', 'ac-label', '開始 / 終了'));
                    const r = el('div', 'ac-row');
                    const st = timeInput(m.start_time, (v) => { m.start_time = v; });
                    const en = timeInput(m.end_time, (v) => { m.end_time = v; });
                    r.append(st, en);
                    f.append(r);
                    const rf = el('div', 'ac-field');
                    rf.append(el('div', 'ac-label', '役割（任意）'));
                    const roleIn = el('input', 'ac-input');
                    roleIn.placeholder = '例: 職長';
                    roleIn.value = m.role || '';
                    roleIn.addEventListener('input', () => { m.role = roleIn.value; });
                    rf.append(roleIn);
                    const mf = el('div', 'ac-field');
                    mf.append(el('div', 'ac-label', '集合時間（任意）'));
                    mf.append(timeInput(m.meeting_time, (v) => { m.meeting_time = v; }));
                    const clear = sheetBtn('時間を消して終日に戻す', () => {
                        m.start_time = ''; m.end_time = '';
                        api.close(); onDone();
                    });
                    const ok = sheetBtn('この内容にする', () => { api.close(); onDone(); }, 'ac-primary');
                    ok.style.width = '100%';
                    clear.style.width = '100%';
                    box.append(f, rf, mf, clear, ok);
                });
            }

            function renderDetailRows() {
                detailRows.innerHTML = '';
                const work = draft.members.filter((m) => m.member_type === 'employee' && (m.assignment_kind || 'work') === 'work');
                for (const m of work) {
                    const row = el('div', 'ac-mrow');
                    const nm = el('div', 'ac-mrowname', m.name);
                    const tm = el('button', 'ac-mrowtime', memberTimeText(m));
                    tm.addEventListener('click', () => openMemberTimeSheet(m, renderDetailRows));
                    // 職長はここで直接切り替えられるようにする。以前は「役割（任意）」の
                    // 自由入力に「職長」と打つしかなく、警告(職長が指定されていません)は
                    // 出るのに指定する場所が見つからない状態だった。
                    // 保存先はこれまでどおり role なので、集計・警告の判定は変えていない。
                    const lead = el('button', 'ac-leadbtn' + (isLeaderRole(m.role) ? ' ac-on' : ''), '職長');
                    lead.title = '職長にする / 解除する';
                    lead.addEventListener('click', () => {
                        m.role = isLeaderRole(m.role) ? '' : LEADER_ROLE;
                        renderDetailRows();
                    });
                    row.append(nm, tm, lead);
                    // 職長以外の役割(手元・レッカー等)を入れている場合はそのまま出す
                    if (m.role && !isLeaderRole(m.role)) row.append(el('span', 'ac-role', m.role));
                    detailRows.append(row);
                }
                if (!work.length) detailRows.append(el('div', 'ac-schedmeta', '社員を選ぶとここに表示されます'));
                renderHaulRows();
            }

            // ---------- 稼働形態(通常 / 下請け応援 / 下請け請負) ----------
            // 現場単位の3択にした。「協力会社が入る」を1種類にまとめていたころは、
            // 人数を把握している応援と、人数を把握していない請負が同じ扱いになり、
            // 月の外注人工が実態と合わなくなっていた。
            const MODE_CHOICES = [
                ['normal', '通常', '自社社員＋必要に応じて協力会社。これまでどおりの配置です。'],
                ['sub_support', '下請け応援',
                    'この日は自社社員が行かず、協力会社に応援で入ってもらう現場。人数を入力し、外注として数えます。'],
                ['sub_contract', '下請け請負',
                    '現場を丸ごと協力会社へ請負で渡している現場。人数は未把握でよく、人工には数えず「現場日」で数えます。'],
            ];
            const subcField = el('div', 'ac-field');
            subcField.append(el('div', 'ac-label', '稼働形態'));
            const modeTokens = el('div', 'ac-tokens');
            const modeHelp = el('div', 'ac-schedmeta');
            function drawModes() {
                modeTokens.innerHTML = '';
                for (const choice of MODE_CHOICES) {
                    const val = choice[0];
                    const on = draft.work_mode === val;
                    const t = el('button', 'ac-token' + (on ? ' ac-on' : '')
                        + (WORK_MODES[val].cls ? ' ' + WORK_MODES[val].cls : ''), choice[1]);
                    if (on && WORK_MODES[val].color) {
                        t.style.background = WORK_MODES[val].color;
                        t.style.borderColor = WORK_MODES[val].color;
                        t.style.color = '#fff';
                    }
                    t.addEventListener('click', () => {
                        draft.work_mode = val;
                        drawModes();
                        renderSubPicked();
                    });
                    modeTokens.append(t);
                    if (on) modeHelp.textContent = choice[2];
                }
            }
            drawModes();
            subcField.append(modeTokens, modeHelp);
            box.append(subcField);

            // ---------- 運搬(運送要員) ----------
            // 迅翔興業ではトラックで資材・人員を運ぶ担当がいる。LifeBearではタイヤ印で
            // 識別していた。運搬だけの人も、運搬してそのまま現場で働く人もいるため、
            // 現場作業とは別枠にして「両方に入れる」ことができるようにしている。
            const haulField = el('div', 'ac-field');
            haulField.append(el('div', 'ac-label', '🚚 運搬（この現場への運搬担当）'));
            const haulRows = el('div');
            const addHaulBtn = el('button', 'ac-btn', '＋ 運搬担当を追加');
            addHaulBtn.addEventListener('click', () => {
                sheet('運搬担当を選ぶ', async (box, api) => {
                    box.append(el('div', 'ac-schedmeta',
                        '運搬は時間帯で管理することが多いため、追加したあと時間と車両を入れてください。'
                        + '同じ人を現場作業にも入れて構いません（兼務できます）。'));
                    const filt = el('input', 'ac-input');
                    filt.placeholder = '社員名・協力会社名で絞り込み';
                    // 協力会社は通信で取りに行く。取れるまで社員だけ先に出す。
                    let companies = [];
                    const empHead = el('div', 'ac-label', '社員');
                    const toks = el('div', 'ac-tokens');
                    const coHead = el('div', 'ac-label', '外注（協力会社）');
                    const coToks = el('div', 'ac-tokens');
                    function draw() {
                        toks.innerHTML = '';
                        coToks.innerHTML = '';
                        const qs = filt.value.trim();
                        for (const e of state.employees) {
                            if (qs && !e.employee_name.includes(qs) && !e.employee_code.includes(qs)) continue;
                            if (draft.members.some((m) => m.assignment_kind === 'haul' && m.employee_code === e.employee_code)) continue;
                            const t = el('button', 'ac-token', e.employee_name);
                            t.addEventListener('click', () => {
                                draft.members.push({
                                    member_type: 'employee', employee_code: e.employee_code, name: e.employee_name,
                                    role: '', meeting_time: '', start_time: '', end_time: '', assignment_kind: 'haul',
                                    vehicle_id: '', vehicle_plate: '',
                                });
                                api.close(); renderDetailRows();
                            });
                            toks.append(t);
                        }
                        if (!toks.children.length) toks.append(el('div', 'ac-schedmeta', '選べる社員がいません'));
                        // 同じ会社が作業と運搬の両方に入ることがあるので、すでに入っていても選べる。
                        for (const co of companies) {
                            if (qs && !co.company_name.includes(qs)) continue;
                            const already = draft.subs.filter((x) => x.subcontractor_company_id === co.id
                                && (x.assignment_kind || 'work') === 'haul').length;
                            const t = el('button', 'ac-token',
                                co.company_name + (already ? '（運搬' + already + '行）' : ''));
                            t.addEventListener('click', () => {
                                draft.subs.push({
                                    member_type: 'subcontractor_company',
                                    subcontractor_company_id: co.id,
                                    company_name: co.company_name,
                                    short_name: co.short_name,
                                    headcount: 1,
                                    assignment_kind: 'haul',
                                    headcount_role: 'haul',
                                    start_time: '', end_time: '',
                                    vehicle_id: '', vehicle_plate: '',
                                    workers: [],
                                });
                                api.close(); renderSubPicked(); renderDetailRows();
                            });
                            coToks.append(t);
                        }
                        if (!coToks.children.length) {
                            coToks.append(el('div', 'ac-schedmeta', companies.length
                                ? '該当する協力会社がありません' : '協力会社を読み込み中...'));
                        }
                    }
                    filt.addEventListener('input', draw);
                    box.append(filt, empHead, toks, coHead, coToks);
                    draw();
                    try {
                        companies = await rpc('assignment_list_subcontractor_companies', { p_employee_code: me }) || [];
                    } catch (e) { companies = []; }
                    if (coToks.isConnected) draw();
                });
            });
            function renderHaulRows() {
                haulRows.innerHTML = '';
                // 運搬は社員だけの仕事ではない。協力会社の人がトラックに乗ることもあるので、
                // ここには社員の運搬と外注の運搬を両方出す(2026-09-06 実機指摘)。
                // 外注の行の実体は draft.subs 側と同じものなので、二重に持たない。
                const hauls = draft.members.filter((m) => m.assignment_kind === 'haul');
                const subHauls = draft.subs.filter((x) => (x.assignment_kind || 'work') === 'haul');
                for (const m of hauls) {
                    const row = el('div', 'ac-mrow');
                    const nm = el('div', 'ac-mrowname');
                    nm.append(el('span', 'ac-haulmark', '🚚'), document.createTextNode(m.name));
                    const r = el('div', 'ac-row');
                    r.style.flex = '1';
                    r.append(timeInput(m.start_time, (v) => { m.start_time = v; }),
                             timeInput(m.end_time, (v) => { m.end_time = v; }));
                    const del = el('button', 'ac-ord', '×');
                    del.addEventListener('click', () => {
                        const i = draft.members.indexOf(m);
                        if (i >= 0) draft.members.splice(i, 1);
                        renderDetailRows();
                    });
                    row.append(nm, r, del);
                    haulRows.append(row);
                    // 使用車両。担当者・時間帯のあとに置く(実際の決め方の順序に合わせる)。
                    haulRows.append(vehicleRow(m));
                }
                for (const sub of subHauls) {
                    const row = el('div', 'ac-mrow');
                    const nm = el('div', 'ac-mrowname');
                    const cnt = (sub.headcount === null || sub.headcount === undefined)
                        ? '未把握' : sub.headcount + '人';
                    nm.append(el('span', 'ac-haulmark', '🚚'),
                        document.createTextNode(sub.company_name + ' ' + cnt));
                    nm.append(el('span', 'ac-role', '外注'));
                    const r = el('div', 'ac-row');
                    r.style.flex = '1';
                    r.append(timeInput(sub.start_time, (v) => { sub.start_time = v; }),
                             timeInput(sub.end_time, (v) => { sub.end_time = v; }));
                    const del = el('button', 'ac-ord', '×');
                    del.addEventListener('click', () => {
                        const i = draft.subs.indexOf(sub);
                        if (i >= 0) draft.subs.splice(i, 1);
                        renderSubPicked();
                        renderDetailRows();
                    });
                    row.append(nm, r, del);
                    haulRows.append(row);
                    // 外注の欄と同じものを見ているので、変えたら向こうの表示も直す
                    haulRows.append(vehicleRow(sub, renderSubPicked));
                }
                if (!hauls.length && !subHauls.length) {
                    haulRows.append(el('div', 'ac-schedmeta', '運搬がある場合だけ追加してください'));
                }
            }
            haulField.append(haulRows, addHaulBtn);

            // 運搬の行で車両を選べるように、先に一覧を用意しておく
            // 車両一覧が届いたら、運搬欄と外注カードの両方を描き直す(どちらでも車両を選べるため)
            loadVehicles().then(() => {
                if (haulRows.isConnected) renderHaulRows();
                if (subPicked.isConnected) renderSubPicked();
            }).catch(() => {});

            renderDetailRows();

            // 並び順は実際の操作順に合わせる。管理者が毎回触るのは「現場」と「社員」の2つで、
            // 種別は既定の「仕事」のままがほとんどのため、色選択を先頭に置くと
            // 社員の選択が画面の下へ押し出されてスクロールが1回増える。
            box.append(siteField, memField, subField, catField, titleField, outField, timeField, noteField, impField,
                       detailField, haulField);
            renderSitePick();
        }

        function timeInput(value, onChange) {
            const i = el('input', 'ac-input');
            i.type = 'time';
            i.value = value || '';
            i.addEventListener('change', () => onChange(i.value));
            return i;
        }

        // 県外の欄を出す予定: 現場がないものと、「現場外」「現場外(県外)」の現場を選んだもの。
        function canMarkOut(draft) { return !draft.site_id || /^現場外/.test(draft.site_name || ''); }

        async function saveDraft(draft) {
            if (!draft.site_id && !String(draft.title || '').trim()) {
                toast('現場を選ぶか、予定の名前を入力してください');
                return false;
            }
            if (!draft.category_id) { toast('種別を選んでください'); return false; }
            // 県外の予定は県と予定の名前(内容)の両方が必須(2026-12-27 Shota指示)。名前は上の確認で必須になっている。
            // 「現場外」の現場を選んだ予定も同じ。こちらは現場があるので、名前の必須をここで確かめる。
            if (canMarkOut(draft) && draft.out_flag) {
                if (!draft.out_pref) { toast('県外の場合は、都道府県を選んでください'); return false; }
                if (!String(draft.title || '').trim()) { toast('県外の場合は、予定の名前（何をしに行くか）を入力してください'); return false; }
            }
            // 2026-10-28 二重送信の防止。登録ログに同じ保存が0.07秒差で2回走った記録が
            // 複数あり(二重タップ・通信が遅いときの押し直し)、新規登録なら同じ配置が
            // 二つできる。保存中の押し直しは無視する。
            if (writeBusy) return false;
            writeBusy = true;
            try {
                return await saveDraftNow(draft);
            } finally { writeBusy = false; }
        }
        async function saveDraftNow(draft) {
            try {
                const saved = await rpc('assignment_save_schedule', {
                    p_employee_code: me,
                    p_schedule_id: draft.schedule_id,
                    // シートを開いた時点の日付で保存する。裏で画面が動いて state.selected が
                    // 変わっても、別の日へ登録されないようにする。
                    p_date: draft.date || state.selected,
                    p_site_id: draft.site_id,
                    p_category_id: draft.category_id,
                    p_title: draft.title || null,
                    p_start_time: draft.start_time || null,
                    p_end_time: draft.end_time || null,
                    p_meeting_time: draft.meeting_time || null,
                    p_note: draft.note || null,
                    p_important_note: draft.important_note || null,
                    p_work_mode: draft.work_mode || 'normal',
                    p_members: draft.members.concat(draft.subs.map((x) => ({
                        member_type: 'subcontractor_company',
                        subcontractor_company_id: x.subcontractor_company_id,
                        // 下請け請負の「未把握」は null のまま送る(サーバー側で人工に数えない)
                        headcount: (x.headcount === null || x.headcount === undefined) ? null : x.headcount,
                        assignment_kind: x.assignment_kind || 'work',
                        headcount_role: x.headcount_role || '',
                        start_time: x.start_time || '',
                        end_time: x.end_time || '',
                        vehicle_id: x.vehicle_id || '',
                        vehicle_plate: x.vehicle_plate || '',
                        haul_concurrent_with_work: !!x.haul_concurrent_with_work,
                        workers: (x.workers || []).map((w) => ({
                            subcontractor_worker_id: w.subcontractor_worker_id || null,
                            name: w.name || '', phone: w.phone || '',
                        })),
                    }))),
                    p_status: 'draft',
                });
                // 県外の印(旅費)。現場がない予定だけ。失敗しても配置の登録は済んでいるので、知らせるだけにする。
                try {
                    const sid = saved && (Array.isArray(saved) ? saved[0] : saved).schedule_id;
                    const isOut = canMarkOut(draft) && !!draft.out_flag;
                    if (sid && (isOut || draft.out_had)) {
                        await rpc('assignment_set_out_info', { p_employee_code: me, p_schedule_id: sid, p_is_out: isOut, p_prefecture: isOut ? draft.out_pref : null });
                    }
                } catch (eOut) { toast('配置は登録しました。県外の印(旅費)は保存できませんでした: ' + (eOut.message || '')); }
                toast('登録しました');
                const savedDate = draft.date || state.selected;
                await Promise.all([
                    loadMonth(), loadDay(),
                    ...(savedDate !== state.selected ? [loadDayData(savedDate, true)] : []),
                ]);
                render();
                refreshMonthGrid(); renderWeekStrip();   // 別の日へ登録した分も、月グリッド・週ストリップに出す
                return true;
            } catch (e) { fail(e); return false; }
        }

        // 1件を1つ上/下へ動かして、その日の並び順すべてをまとめて保存する。
        // サーバー側は「その日の全idを順番に受け取る」設計なので、
        // 将来ドラッグ操作を足す場合もこの関数を差し替えるだけで済む。
        async function moveScheduleOrder(scheduleId, delta) {
            const list = state.day_data.schedules || [];
            const ids = list.map((x) => x.id);
            const i = ids.indexOf(scheduleId);
            const j = i + delta;
            if (i < 0 || j < 0 || j >= ids.length) return;
            // 表示は種別ごとにまとまるので、並べ替えられるのは同じ種別の中だけ。
            // 隣が別の種別だと保存しても表示順が変わらず、押したのに動かないように見えてしまう。
            if (list[i].category_id !== list[j].category_id) {
                toast('同じ種別の中でだけ並べ替えられます');
                return;
            }
            ids[i] = ids[j]; ids[j] = scheduleId;
            try {
                await rpc('assignment_set_schedule_order', {
                    p_employee_code: me, p_date: state.selected, p_schedule_ids: ids,
                });
                await Promise.all([loadMonth(), loadDay()]);
                render();
            } catch (e) { fail(e); }
        }

        // 重複警告から直接「どの配置を直すか」を選んで編集画面へ入る。
        // 同じ社員が複数の現場に入っているため、警告を見た人が一覧から
        // 該当の現場を自分で探し直すことになっていた。
        function openIssueEditPicker(issue) {
            const targets = (issue.targets || []).filter((t) => t && t.schedule_id);
            if (!targets.length) { toast('対象の配置が見つかりませんでした'); return; }
            const open = (scheduleId) => {
                const sched = (state.day_data.schedules || []).find((x) => x.id === scheduleId);
                if (!sched) { toast('対象の配置が見つかりませんでした'); return; }
                openEntrySheet(sched);
            };
            if (targets.length === 1) { open(targets[0].schedule_id); return; }
            sheet('どちらを編集しますか？', (box, api) => {
                box.append(el('div', 'ac-schedmeta',
                    `${issue.employee_name || ''} の時間が重なっています。直したい方を選んでください。`));
                for (const t of targets) {
                    const b = el('button', 'ac-pickrow');
                    b.append(el('div', 'ac-pickname', t.label));
                    b.append(el('div', 'ac-picktime', t.time_label || '終日'));
                    b.addEventListener('click', () => { api.close(); open(t.schedule_id); });
                    box.append(b);
                }
            });
        }

        async function approveDoubleBooking(employeeCode, approve) {
            try {
                const r = await rpc('assignment_approve_double_booking', {
                    p_employee_code: me, p_target_employee_code: employeeCode,
                    p_date: state.selected, p_approve: approve, p_reason: null,
                });
                toast(`${r.employee_name} の複数現場配置を${approve ? '承認しました' : '承認取消しました'}`);
                await loadDay();
                render();
            } catch (e) { fail(e); }
        }

        async function deleteSchedule(s) {
            const ok = await confirmSheet(
                `「${s.label}」の配置を削除します。\nこの現場に入っている ${s.members.length}名 の配置も一緒に消えます。`,
                '削除する', true);
            if (!ok) return;
            try {
                await rpc('assignment_delete_schedule', { p_employee_code: me, p_schedule_id: s.id, p_reason: null });
                toast('削除しました');
                await Promise.all([loadMonth(), loadDay()]);
                render();
            } catch (e) { fail(e); }
        }

        // 「A現場は昨日と同じ、B現場はメンバー変更、C現場は終了」が日常なので、
        // 全部コピーだけでなく現場を選んでコピーできるようにする。
        function openCopySheet() {
            let from = addDays(state.selected, -1);
            sheet(`${labelDate(state.selected)} へコピー`, (box, api) => {
                const selected = new Set();
                let rows = [];

                const dateRow = el('div', 'ac-field');
                dateRow.append(el('div', 'ac-label', 'どの日からコピーするか'));
                // 実際に配置が入っている日を候補として並べる。
                // 以前は前日が既定で、他の日を選ぶには日付欄を手で操作するしかなく、
                // 前日に配置が無いと「前日からしかコピーできない」ように見えていた。
                // 過去だけでなく先の日も候補に出す(先に組んだ予定を流用することがある)。
                const quick = el('div', 'ac-tokens ac-copydates');
                dateRow.append(quick);
                const dateInput = el('input', 'ac-input');
                dateInput.type = 'date';
                dateInput.value = from;
                dateRow.append(el('div', 'ac-schedmeta', '候補に無い日は、下の日付欄から直接選べます。'));
                dateRow.append(dateInput);
                box.append(dateRow);

                function drawDates(dates) {
                    quick.innerHTML = '';
                    if (!dates.length) {
                        quick.append(el('div', 'ac-schedmeta', 'コピーできる配置がある日が見つかりませんでした。'));
                        return;
                    }
                    for (const d of dates) {
                        const t = el('button', 'ac-token' + (d.date === from ? ' ac-on' : ''));
                        const dd = parseYmd(d.date);
                        t.append(el('span', 'ac-copyday',
                            `${dd.getMonth() + 1}/${dd.getDate()}(${DOW_JP[dd.getDay()]})`));
                        t.append(el('span', 'ac-copymeta', `${d.site_count}現場 ${d.member_count}人`));
                        t.title = labelDate(d.date)
                            + (d.direction === 'future' ? '（先の予定）' : '')
                            + ` ${d.site_count}現場 ${d.member_count}人`;
                        t.addEventListener('click', () => {
                            if (d.date === from) return;
                            from = d.date;
                            dateInput.value = from;
                            selected.clear();
                            drawDates(dates);
                            reload();
                        });
                        quick.append(t);
                    }
                }

                // 候補日の取得。前日に配置が無ければ、いちばん近い過去の日を初期値にする。
                (async () => {
                    let dates = [];
                    try {
                        dates = await rpc('assignment_list_copy_dates',
                            { p_employee_code: me, p_to_date: state.selected, p_limit: 14 }) || [];
                    } catch (e) { quick.append(el('div', 'ac-schedmeta', '候補日を取得できませんでした。')); return; }
                    if (!dates.some((d) => d.date === from)) {
                        const past = dates.filter((d) => d.direction === 'past');
                        const pick = (past[0] || dates[0]);
                        if (pick) {
                            from = pick.date;
                            dateInput.value = from;
                            selected.clear();
                            reload();
                        }
                    }
                    drawDates(dates);
                })();

                const listWrap = el('div');
                box.append(listWrap);

                const foot = el('div', 'ac-field');
                const copySelected = el('button', 'ac-btn ac-primary', '選んだ現場をコピー');
                copySelected.style.width = '100%';
                foot.append(copySelected);
                // 「その日を全部コピー」は一度に大量の配置を書き換えるため管理者のみ
                // (2026-09-01 権限仕様 §6。サーバー側でも同じ判定を行う)。
                const copyAll = el('button', 'ac-btn', 'この日を全部コピー');
                if (state.isAdmin) {
                    copyAll.style.width = '100%';
                    copyAll.style.marginTop = '6px';
                    foot.append(copyAll);
                }
                box.append(foot);

                async function run(ids) {
                    try {
                        const r = await rpc('assignment_copy_schedules', {
                            p_employee_code: me, p_from_date: from, p_to_date: state.selected,
                            p_schedule_ids: ids, p_replace: false,
                        });
                        api.close();
                        toast(r.copied
                            ? `${r.copied}件コピーしました${r.skipped ? `（同じ現場${r.skipped}件はそのまま）` : ''}`
                            : 'コピーできる配置がありませんでした');
                        await Promise.all([loadMonth(), loadDay()]);
                        render();
                        refreshMonthGrid(); renderWeekStrip();
                    } catch (e) { fail(e); }
                }
                copySelected.addEventListener('click', () => {
                    if (!selected.size) { toast('コピーする現場を選んでください'); return; }
                    run([...selected]);
                });
                copyAll.addEventListener('click', () => run(null));

                async function reload() {
                    listWrap.innerHTML = '';
                    listWrap.append(el('div', 'ac-empty', '読み込み中...'));
                    try {
                        rows = await rpc('assignment_list_copy_source', {
                            p_employee_code: me, p_from_date: from, p_to_date: state.selected,
                        });
                    } catch (e) { listWrap.innerHTML = ''; fail(e); return; }
                    listWrap.innerHTML = '';
                    if (!rows.length) {
                        listWrap.append(el('div', 'ac-empty', `${labelDate(from)} には配置がありません`));
                        return;
                    }
                    const label = el('div', 'ac-label ac-labelrow');
                    label.append(el('span', null, `${labelDate(from)} の配置（タップで選択）`));
                    const selCount = el('span', 'ac-selcount', '0件');
                    label.append(selCount);
                    listWrap.append(label);

                    const list = el('div', 'ac-list');
                    list.style.maxHeight = 'none';
                    for (const row of rows) {
                        const it = el('div', 'ac-listitem' + (row.already_exists ? ' ac-disabled' : ''));
                        const nm = el('div', 'ac-menutitle', row.label);
                        nm.style.borderLeft = `5px solid ${row.color || '#1a73e8'}`;
                        nm.style.paddingLeft = '6px';
                        it.append(nm);
                        it.append(el('div', 'ac-sub2', row.already_exists
                            ? 'この日に同じ現場が既にあります'
                            : `${row.category_name} ／ ${row.member_count}人 ／ ${row.members}`));
                        if (!row.already_exists) {
                            it.addEventListener('click', () => {
                                if (selected.has(row.schedule_id)) { selected.delete(row.schedule_id); it.classList.remove('ac-picked-row'); }
                                else { selected.add(row.schedule_id); it.classList.add('ac-picked-row'); }
                                selCount.textContent = `${selected.size}件`;
                            });
                        }
                        list.append(it);
                    }
                    listWrap.append(list);
                }
                dateInput.addEventListener('change', () => {
                    if (!dateInput.value || dateInput.value === state.selected) return;
                    from = dateInput.value;
                    selected.clear();
                    reload();
                });
                reload();
            });
        }

        // 詳細画面から「この現場だけ翌日へコピー」
        async function copyScheduleToDate(scheduleId, label, toDate) {
            try {
                const r = await rpc('assignment_copy_schedules', {
                    p_employee_code: me, p_from_date: state.selected, p_to_date: toDate,
                    p_schedule_ids: [scheduleId], p_replace: false,
                });
                if (r.copied) toast(`${label} を ${labelDate(toDate)} へコピーしました`);
                else toast(`${labelDate(toDate)} には既に同じ現場があります`);
                await loadMonth();
                render();
                // コピー先(別の日)の月グリッドと週ストリップも描き直す(2026-10-30: 翌日へコピーしても、コピー先の日に出なかった)
                refreshMonthGrid(); renderWeekStrip();
            } catch (e) { fail(e); }
        }

        async function confirmDay() {
            const errs = ((state.issues && state.issues.issues) || []).filter((i) => i.severity === 'error');
            if (errs.length) {
                const msg = errs.map((i) => '・' + i.message).join('\n');
                const ok = await confirmSheet(
                    `次の問題があります。\n\n${msg}\n\nこのまま確定して社員へ通知しますか?`,
                    'このまま確定する', true);
                if (!ok) return;
            }
            try {
                const r = await rpc('assignment_confirm_day', { p_employee_code: me, p_date: state.selected });
                toast(`確定しました（${r.notified}名へ通知）`);
                await Promise.all([loadMonth(), loadDay()]);
                render();
            } catch (e) { fail(e); }
        }

        // -----------------------------------------------------------
        // LINE共有・履歴・カテゴリ・メニュー
        // -----------------------------------------------------------
        function openLineSheet() {
            sheet('LINE共有用テキスト', async (box) => {
                const area = el('textarea', 'ac-input');
                area.rows = 16;
                area.value = '読み込み中...';
                box.append(area);
                const row = el('div', 'ac-field');
                const copy = sheetBtn('コピーする', async () => {
                    try {
                        await navigator.clipboard.writeText(area.value);
                        toast('コピーしました。LINEへ貼り付けてください');
                    } catch (_) {
                        area.select();
                        toast('テキストを選択しました。長押しでコピーしてください');
                    }
                }, 'ac-primary');
                row.append(copy);
                box.append(row);
                box.append(el('div', 'ac-schedmeta',
                    '社員ポータルの個別通知とは別に、移行期のあいだは全体LINEへも貼り付けて共有します。'));
                try {
                    area.value = await rpc('assignment_get_line_share_text', { p_employee_code: me, p_date: state.selected });
                } catch (e) { area.value = ''; fail(e); }
            });
        }

        // 誰でも配置を編集できる代わりに、「誰が・いつ・何を・どう変えたか」を
        // 社員自身がこの画面から必ず追えるようにする(2026-09-01 権限仕様 §4)。
        // 管理者はここから削除前の状態へ戻せる(§5)。戻した操作自体も履歴に残る。
        const CHANGE_TYPE_LABEL = {
            create: '追加', update: '変更', delete: '削除', move: '移動',
            order: '並び替え', copy: 'コピー', confirm: '確定', restore: '復元',
        };

        function openHistorySheet() {
            sheet(`${labelDate(state.selected)} の変更履歴`, async (box) => {
                async function reload() {
                    box.innerHTML = '';
                    box.append(el('div', 'ac-empty', '読み込み中...'));
                    let rows = [];
                    try { rows = await rpc('assignment_get_change_log', { p_employee_code: me, p_date: state.selected }); }
                    catch (e) { box.innerHTML = ''; fail(e); return; }
                    box.innerHTML = '';
                    box.append(el('div', 'ac-schedmeta',
                        'この日の配置を誰が変更したかの記録です。削除しても記録は消えません。'));
                    if (!rows.length) { box.append(el('div', 'ac-empty', '変更履歴はありません')); return; }
                    for (const r of rows) {
                        const item = el('div', 'ac-result');
                        const t = new Date(r.created_at);
                        const who = r.changed_by_employee_code
                            ? `${r.changed_by}（${r.changed_by_employee_code}）`
                            : r.changed_by;
                        item.append(el('div', 'ac-rdate',
                            `${pad(t.getHours())}:${pad(t.getMinutes())}　${CHANGE_TYPE_LABEL[r.change_type] || r.change_type}　${who}`));
                        item.append(el('div', 'ac-rmem', r.summary));
                        const meta = [];
                        if (r.site_name) meta.push(`現場: ${r.site_name}`);
                        if (r.target_employee_name) meta.push(`対象: ${r.target_employee_name}`);
                        if (r.reason) meta.push(`理由: ${r.reason}`);
                        if (meta.length) item.append(el('div', 'ac-schedmeta', meta.join('　')));
                        // 「この状態に戻す」は影響が大きいため管理者のみ。
                        if (state.isAdmin && r.can_restore) {
                            const btns = el('div', 'ac-issuebtns');
                            const b = el('button', 'ac-btn ac-sm ac-primary', 'この状態に戻す');
                            b.addEventListener('click', async () => {
                                // 確認はアプリ内の確認シートで行う。window.confirm は
                                // 画面の見た目が揃わないうえ、実ブラウザでの検証もできない。
                                const ok = await confirmSheet(
                                    `${r.summary}\n\nこの削除を取り消して、削除する直前の状態へ戻します。`,
                                    'この状態に戻す', false);
                                if (!ok) return;
                                b.disabled = true;
                                try {
                                    await rpc('assignment_restore_schedule',
                                        { p_employee_code: me, p_change_log_id: r.id, p_reason: '変更履歴から復元' });
                                    toast('削除する前の状態へ戻しました');
                                    // 月グリッドにも戻さないと、復元したのに月表示から消えたままになる
                                    await Promise.all([loadMonth(), loadDay()]);
                                    render();
                                    await reload();
                                } catch (e) { b.disabled = false; fail(e); }
                            });
                            btns.append(b);
                            item.append(btns);
                        }
                        box.append(item);
                    }
                }
                await reload();
            });
        }

        // 社員ごとの基本役割。社員を配置したときの当日役割の初期値になる。
        // 事務員を現場の予定へ入れても事務のまま数えられるようにするための設定で、
        // 「その日だけ職人」といった例外は当日の役割変更で上書きする。
        const BASE_ROLES = [
            { v: '', label: '自動（部署から判定）' },
            { v: 'craft', label: '職人' },
            { v: 'office', label: '事務' },
            { v: 'sales', label: '営業' },
            { v: 'doba', label: '土場' },
            { v: 'haul', label: '運搬' },
            { v: 'other', label: 'その他' },
        ];
        function openBaseRoleSheet(initialFilter) {
            sheet('社員の基本役割', async (box) => {
                box.append(el('div', 'ac-schedmeta',
                    'その社員がふだん何として数えられるかです。配置したときの当日役割の初期値になります'
                    + '（例: 基本役割が「事務」の人は、現場の予定に入れてもその日は事務として数えます）。'
                    + 'その日だけ変えたい場合は、日別画面で名前を押して「当日の役割を変える」を使ってください。'));
                box.append(el('div', 'ac-schedmeta',
                    '未設定の社員は、これまでどおり部署名からの判定で動きます（勝手に職人へ固定しません）。'
                    + '現在どう判定されているかは各行に出しています。'));
                let rows = [];
                try { rows = await rpc('assignment_list_employee_base_roles', { p_employee_code: me }); }
                catch (e) { fail(e); return; }

                const filt = el('input', 'ac-input');
                filt.placeholder = '社員名で絞り込み';
                if (initialFilter) filt.value = initialFilter;
                box.append(filt);
                const list = el('div', 'ac-list ac-listfull');
                box.append(list);

                function draw() {
                    list.innerHTML = '';
                    const q = filt.value.trim();
                    for (const r of rows) {
                        if (q && !(r.employee_name || '').includes(q)) continue;
                        const it = el('div', 'ac-listitem ac-memrow');
                        const nm = el('div', 'ac-mrowname');
                        const eff = ROLE_LABELS[r.effective_role] || ROLE_LABELS.craft;
                        nm.append(el('span', 'ac-rtag ac-role-' + eff.key, eff.label));
                        nm.append(el('span', 'ac-menutitle', r.employee_name));
                        it.append(nm);
                        const sel = el('select', 'ac-input');
                        for (const g of BASE_ROLES) {
                            const o = el('option', null, g.label);
                            o.value = g.v;
                            sel.append(o);
                        }
                        sel.value = r.base_role || '';
                        sel.addEventListener('change', async () => {
                            try {
                                const res = await rpc('assignment_set_employee_base_role', {
                                    p_employee_code: me, p_target_employee_code: r.employee_code,
                                    p_role: sel.value || null,
                                });
                                r.base_role = res.base_role;
                                r.effective_role = res.effective_role;
                                toast(`${r.employee_name} の基本役割を保存しました`);
                                await Promise.all([loadMonth(), loadDay()]);
                                render();
                                draw();
                            } catch (e) { fail(e); }
                        });
                        it.append(sel);
                        if (!r.base_role) {
                            it.append(el('div', 'ac-sub2',
                                `未設定（いまは ${eff.label} として判定・部署: ${r.department || '未登録'}）`));
                        }
                        list.append(it);
                    }
                    if (!list.children.length) list.append(el('div', 'ac-empty', '該当する社員がいません'));
                }
                filt.addEventListener('input', draw);
                draw();
            });
        }

        // 人数集計グループの選択肢。ここで選んだ枠が、上部の人数サマリー・
        // 月集計・当日の役割の初期値のすべてに効く(1か所で決まる)。
        const HEADCOUNT_GROUPS = [
            { v: 'craft', label: '職人', deploy: true },
            { v: 'office', label: '事務', deploy: true },
            { v: 'sales', label: '営業', deploy: true },
            { v: 'doba', label: '土場', deploy: true },
            { v: 'haul', label: '運搬', deploy: true },
            { v: 'other', label: 'その他', deploy: true },
            { v: '', label: '人数集計対象外', deploy: false },
        ];
        function groupSelect(current, countsAsDeployment) {
            const sel = el('select', 'ac-input');
            for (const g of HEADCOUNT_GROUPS) {
                const o = el('option', null, g.label);
                o.value = g.v;
                sel.append(o);
            }
            // 枠が未設定でも「人数に数える」種別は、社員マスターの職種で判定する
            // 従来動作。選択肢としては出さず、いちばん近い表示に寄せる。
            sel.value = current || (countsAsDeployment ? 'craft' : '');
            return sel;
        }

        function openCategorySheet() {
            sheet('種別・カテゴリー管理', async (box) => {
                async function reload() {
                    box.innerHTML = '';
                    box.append(el('div', 'ac-schedmeta',
                        '配置を作るときに選ぶ「種別」の一覧です。ここで決めた集計グループが、'
                        + 'その配置に入れた人の当日の役割の初期値になります'
                        + '（例: 種別「事務仕事」の予定に入れた人は、その日は事務として数えます）。'));

                    let rows = [];
                    try { rows = await rpc('assignment_list_categories', { p_employee_code: me, p_include_inactive: true }); }
                    catch (e) { fail(e); return; }

                    // --- 新しい種別の追加(一覧の上に置く) ---
                    // 以前は28件の一覧の下にあり、実機では「追加する枠が無い」と
                    // 見えていた。いちばん使う操作なので先頭へ出す。
                    const add = el('div', 'ac-catcard ac-catadd');
                    add.append(el('div', 'ac-label', '＋ 新しい種別を追加'));
                    const newTop = el('div', 'ac-cattop');
                    const newColor = el('input', 'ac-catcolor');
                    newColor.type = 'color';
                    newColor.value = '#8d6e63';
                    const newName = el('input', 'ac-input ac-catname');
                    newName.placeholder = '種別の名前（例: ラーメン店 / 安全講習 / 資材整理）';
                    newTop.append(newColor, newName);
                    add.append(newTop);
                    const newGroupRow = el('div', 'ac-cattop');
                    newGroupRow.append(el('span', 'ac-steplabel', '人数集計'));
                    const newGroup = groupSelect('other', true);
                    newGroupRow.append(newGroup);
                    add.append(newGroupRow);
                    let newActive = true;
                    const newActiveBtn = el('button', 'ac-token ac-on', '使う');
                    newActiveBtn.addEventListener('click', () => {
                        newActive = !newActive;
                        newActiveBtn.textContent = newActive ? '使う' : '使わない';
                        newActiveBtn.classList.toggle('ac-on', newActive);
                    });
                    add.append(newActiveBtn);
                    const addBtn = el('button', 'ac-btn ac-primary', 'この種別を追加');
                    addBtn.style.width = '100%';
                    addBtn.addEventListener('click', async () => {
                        if (!newName.value.trim()) { toast('種別の名前を入力してください'); return; }
                        try {
                            await rpc('assignment_upsert_category', {
                                p_employee_code: me, p_id: null, p_name: newName.value,
                                p_color: newColor.value, p_sort_order: null, p_is_active: newActive,
                                p_counts_as_deployment: newGroup.value !== '',
                                p_headcount_group: newGroup.value || null,
                            });
                            toast('追加しました');
                            await Promise.all([loadMonth(), loadDay()]);
                            render();
                            reload();
                        } catch (e) { fail(e); }
                    });
                    add.append(addBtn);
                    add.append(el('div', 'ac-schedmeta',
                        '追加するとすぐ、配置の追加画面・当日の役割の候補・月集計の内訳で使えます。'));
                    box.append(add);

                    for (let i = 0; i < rows.length; i += 1) {
                        const c = rows[i];
                        const card = el('div', 'ac-catcard');

                        const top = el('div', 'ac-cattop');
                        const swatch = el('input', 'ac-catcolor');
                        swatch.type = 'color';
                        swatch.value = c.color;
                        const name = el('input', 'ac-input ac-catname');
                        name.value = c.name;
                        top.append(swatch, name);
                        card.append(top);

                        const opts = el('div', 'ac-catopts');
                        const deploy = el('button', 'ac-token' + (c.counts_as_deployment ? ' ac-on' : ''),
                            c.counts_as_deployment ? '人数に数える' : '人数に数えない');
                        deploy.addEventListener('click', () => {
                            c.counts_as_deployment = !c.counts_as_deployment;
                            deploy.textContent = c.counts_as_deployment ? '人数に数える' : '人数に数えない';
                            deploy.classList.toggle('ac-on', c.counts_as_deployment);
                        });
                        const active = el('button', 'ac-token' + (c.is_active ? ' ac-on' : ''),
                            c.is_active ? '使う' : '使わない');
                        active.addEventListener('click', () => {
                            c.is_active = !c.is_active;
                            active.textContent = c.is_active ? '使う' : '使わない';
                            active.classList.toggle('ac-on', c.is_active);
                        });
                        // 上部の人数サマリー・月集計でこの種別をどの枠に数えるか。
                        // 送り式のボタンだと選べる枠が隠れて分かりにくかったため、
                        // 選択肢がすべて見えるプルダウンにした。
                        const group = groupSelect(c.headcount_group, c.counts_as_deployment);
                        group.title = '上部の人数サマリーでこの種別をどこに数えるか';
                        group.addEventListener('change', () => {
                            c.headcount_group = group.value || null;
                            if (!group.value) {
                                c.counts_as_deployment = false;
                            } else if (!c.counts_as_deployment) {
                                c.counts_as_deployment = true;
                            }
                            deploy.textContent = c.counts_as_deployment ? '人数に数える' : '人数に数えない';
                            deploy.classList.toggle('ac-on', c.counts_as_deployment);
                        });
                        const up = el('button', 'ac-ord', '↑');
                        const down = el('button', 'ac-ord', '↓');
                        up.addEventListener('click', () => moveCategory(rows, i, -1));
                        down.addEventListener('click', () => moveCategory(rows, i, 1));
                        const save = el('button', 'ac-btn ac-sm ac-primary', '保存');
                        save.addEventListener('click', async () => {
                            try {
                                await rpc('assignment_upsert_category', {
                                    p_employee_code: me, p_id: c.id, p_name: name.value,
                                    p_color: swatch.value, p_sort_order: c.sort_order,
                                    p_is_active: c.is_active, p_counts_as_deployment: c.counts_as_deployment,
                                    p_headcount_group: c.headcount_group || null,
                                });
                                toast('保存しました');
                                await loadMonth(); await loadDay(); render();
                            } catch (e) { fail(e); }
                        });
                        opts.append(deploy, group, active, el('div', 'ac-spacer'), up, down, save);
                        card.append(opts);

                        if (c.usage_count > 0) {
                            card.append(el('div', 'ac-sub2', `${c.usage_count}件の配置で使用中`));
                        }
                        box.append(card);
                    }

                    async function moveCategory(list, idx, delta) {
                        const j = idx + delta;
                        if (j < 0 || j >= list.length) return;
                        const a = list[idx], b = list[j];
                        const tmp = a.sort_order; a.sort_order = b.sort_order; b.sort_order = tmp;
                        try {
                            for (const x of [a, b]) {
                                await rpc('assignment_upsert_category', {
                                    p_employee_code: me, p_id: x.id, p_name: x.name, p_color: x.color,
                                    p_sort_order: x.sort_order, p_is_active: x.is_active,
                                    p_counts_as_deployment: x.counts_as_deployment,
                                });
                            }
                            await loadMonth(); render();
                            reload();
                        } catch (e) { fail(e); }
                    }

                }
                reload();
            });
        }

        // 外注会社の表示略称(月表示で「人手3」と出すための短い名前)
        function openCompanyShortNameSheet() {
            sheet('外注会社の表示略称', async (box) => {
                box.append(el('div', 'ac-schedmeta',
                    '月表示の1日セルは狭いため、「株式会社ひとで工業 3人」ではなく「人手3」と出します。'
                    + '略称を空にすると正式名称をそのまま使います。会社の追加や正式名称の変更は社員ポータルの外注マスターで行います。'));
                let rows = [];
                try { rows = await rpc('assignment_list_subcontractor_companies', { p_employee_code: me }); }
                catch (e) { fail(e); return; }
                for (const co of rows) {
                    const card = el('div', 'ac-catcard');
                    card.append(el('div', 'ac-menutitle', co.company_name));
                    const row = el('div', 'ac-cattop');
                    const input = el('input', 'ac-input');
                    input.value = co.short_name || '';
                    input.placeholder = '略称（例: 人手）';
                    const save = el('button', 'ac-btn ac-sm ac-primary', '保存');
                    save.addEventListener('click', async () => {
                        try {
                            await rpc('assignment_set_company_short_name', {
                                p_employee_code: me, p_company_id: co.id, p_short_name: input.value,
                            });
                            toast('保存しました');
                            await loadMonth(); await loadDay(); render();
                        } catch (e) { fail(e); }
                    });
                    row.append(input, save);
                    card.append(row);
                    box.append(card);
                }
            });
        }

        // 車両マスターは社員ポータルが持つ共通マスターへ移した(2026-09-05)。
        // 配置・運搬だけでなく車両名簿・車検・保険・点検・リース管理などから共通利用するため、
        // カレンダーが所有せず参照だけする。ここでは編集させず、置き場所だけ案内する。
        function openVehicleMasterSheet() {
            sheet('車両マスター', async (box) => {
                box.append(el('div', 'ac-schedmeta',
                    '車両の登録・編集・使用停止は、社員ポータルの「日報管理 → トラックマスター」(管理者は「管理 → 車両マスター管理」でも可)で行います。'
                    + 'ここで見えているのは、そこに登録されている使用中の車両です。'));
                const list = el('div', 'ac-list');
                box.append(list);
                let rows = [];
                try { rows = await loadVehicles(); } catch (e) { /* 下の空表示で伝える */ }
                if (!rows.length) {
                    list.append(el('div', 'ac-schedmeta', 'まだ1台も登録されていません。'));
                }
                for (const t of rows) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', t.name));
                    const parts = [t.ownership === 'lease' ? 'リース' : '自社'];
                    if (t.vehicle_type) parts.push(t.vehicle_type);
                    if (t.size_class) parts.push(t.size_class);
                    parts.push(t.plate_number || 'ナンバー未登録（使う日に入力）');
                    it.append(el('div', 'ac-sub2', parts.join(' / ')));
                    list.append(it);
                }
                const a = el('a', 'ac-btn', '社員ポータルを開く');
                a.href = '../';
                box.append(a);
            });
        }

        // カレンダー設定(種別・略称などの入口をまとめる)
        function openSettingsSheet() {
            sheet('カレンダー設定', (box, api) => {
                const items = [
                    ['社員の基本役割', '事務・土場・営業など、その社員がふだん何として数えられるか', () => { api.close(); openBaseRoleSheet(); }],
                    ['種別・カテゴリー管理', '色・並び順・人数集計の対象かどうか。新しい種別の追加もここ', () => { api.close(); openCategorySheet(); }],
                    ['車両マスター', '運搬で選べる車両の確認。登録・編集は社員ポータルの車両マスター管理', () => { api.close(); openVehicleMasterSheet(); }],
                    ['外注会社の表示略称', '月表示で「人手3」のように短く出すための略称', () => { api.close(); openCompanyShortNameSheet(); }],
                    ['メールから抽出された予定候補', 'メール秘書AIが見つけた日付を候補として取り込む', () => { api.close(); openMailCandidateSheet(); }],
                ];
                for (const [title, desc, fn] of items) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', title));
                    it.append(el('div', 'ac-sub2', desc));
                    it.addEventListener('click', fn);
                    box.append(it);
                }
            });
        }

        function openMenuSheet() {
            sheet('メニュー', (box, api) => {
                const items = [
                    ['自分の予定を見る', '社員として自分の配置を確認する画面', () => { api.close(); state.view = 'me'; loadMine().then(render); }],
                    [state.showNames ? '月表示: 社員名を隠す' : '月表示: 社員名も出す',
                        '現場名の下に配置された人の姓を出す（そのぶん表示件数は減ります）', () => {
                            state.showNames = !state.showNames; api.close(); render();
                        }],
                    [`月表示の件数: ${state.maxChipsOverride ? state.maxChipsOverride + '件' : '自動（画面の高さに合わせる）'}`,
                        'タップするたびに切り替わります', () => {
                            const cur = state.maxChipsOverride;
                            state.maxChipsOverride = cur === null ? 3 : (cur >= 9 ? null : cur + 1);
                            api.close(); render();
                        }],
                ];
                if (state.isAdmin) {
                    items.push(['⚙ カレンダー設定', '種別の追加・色の変更・外注会社の略称', () => { api.close(); openSettingsSheet(); }]);
                }
                for (const [title, desc, fn] of items) {
                    const it = el('div', 'ac-listitem');
                    it.append(el('div', 'ac-menutitle', title));
                    if (desc) it.append(el('div', 'ac-sub2', desc));
                    it.addEventListener('click', fn);
                    box.append(it);
                }
            });
        }

        function openMailCandidateSheet() {
            sheet('メール秘書AIが抽出した予定候補', async (box) => {
                box.append(el('div', 'ac-empty', '読み込み中...'));
                try {
                    const rows = await rpc('assignment_list_mail_candidates', { p_employee_code: me, p_days_ahead: 90 });
                    box.innerHTML = '';
                    box.append(el('div', 'ac-schedmeta',
                        'メールから抽出された日付は、そのままでは確定予定にしません。取り込むと「候補」として登録され、内容を確認して確定するまで社員へ通知されません。'));
                    if (!rows.length) { box.append(el('div', 'ac-empty', '候補はありません')); return; }
                    for (const r of rows) {
                        const item = el('div', 'ac-result');
                        item.append(el('div', 'ac-rdate', r.date));
                        item.append(el('div', 'ac-rlabel', r.title));
                        if (r.already_imported) {
                            item.append(el('div', 'ac-rmem', '取り込み済み'));
                        } else {
                            const b = el('button', 'ac-btn ac-sm', '候補として取り込む');
                            b.addEventListener('click', async () => {
                                try {
                                    await rpc('assignment_import_mail_candidate', { p_employee_code: me, p_calendar_event_id: r.calendar_event_id });
                                    toast('候補として取り込みました');
                                    jumpTo(r.date);
                                } catch (e) { fail(e); }
                            });
                            item.append(b);
                        }
                        box.append(item);
                    }
                } catch (e) { box.innerHTML = ''; fail(e); }
            });
        }

        // -----------------------------------------------------------
        // 全体描画
        // -----------------------------------------------------------
        // stickyの吸着位置に使うヘッダー高さを実測して反映する。
        // Safe Area(ノッチ)や狭幅時のpadding変更で高さが変わるため、固定値にしない。
        // 同じ値を書き直すだけでもスタイルの再計算が起きる。1px単位のぶれを
        // 上部へ伝えないよう、実際に変わったときだけ書き換える(2026-09-04)。
        let lastHeights = '';
        function syncHeaderHeight() {
            const z = zoomFactor();
            const h = Math.round(elHeader.getBoundingClientRect().height / z);
            const d = elWeekNav.style.display === 'none'
                ? 0 : Math.round(elWeekNav.getBoundingClientRect().height / z);
            const key = h + '/' + d;
            if (key === lastHeights) return;
            lastHeights = key;
            if (h > 0) root.style.setProperty('--ac-header-h', `${h}px`);
            root.style.setProperty('--ac-datebar-h', `${d}px`);
            root.style.setProperty('--ac-stick-h', `${h + d}px`);
        }

        // このモジュールの上に別の帯(開発用シェルのSTAGING帯、統合後は社員ポータルの
        // ヘッダー等)がある場合、その高さぶんだけ自分の高さを縮める。
        // これをやらないと画面からはみ出し、結局ページ全体がスクロールしてしまう。
        // 載せた側が画面の下へ固定しているもの(社員ポータルの下タブ等)の高さを測る。
        // 以前はポータル側のCSSが 64px と決め打ちしていたが、実際の下タブは 82px あり、
        // 月表示の最後の週がその下へ隠れていた(2026-09-06 実機指摘)。決め打ちをやめ、
        // カレンダー自身が実測する。自分の高さに影響されない要素だけを見るので、
        // 「高さを変える→測り直す→また高さが変わる」の往復にはならない。
        function hostBottomInset() {
            const vh = window.innerHeight || 0;
            if (!vh) return 0;
            let inset = 0;
            for (const node of document.querySelectorAll('body *')) {
                if (node === root || node.contains(root) || root.contains(node)) continue;
                const st = getComputedStyle(node);
                if (st.position !== 'fixed' && st.position !== 'sticky') continue;
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = node.getBoundingClientRect();
                if (r.height < 8) continue;
                if (r.bottom < vh - 4) continue;      // 画面の底に接していない
                if (r.top < vh * 0.5) continue;       // 画面の下半分にない(全画面の覆い等は数えない)
                inset = Math.max(inset, Math.round(vh - r.top));
            }
            return Math.min(inset, Math.round(vh * 0.4));
        }

        function syncHostOffset() {
            // ポータルは広い画面で html 全体を拡大する(style.css の zoom: 1.15〜2)。その拡大の中では
            // 画面の高さ(vh/innerHeight)と要素の位置(getBoundingClientRect)は「見た目の px」で、
            // CSS の px とは拡大率ぶんずれる。ずれたまま高さを決めると、カレンダーが拡大率の倍だけ
            // 画面より高くなり、下が切れてスクロールもできなかった(2026-12-04 Shota指摘「下の月が見えない」)。
            // 測った値を拡大率で割って、CSS の px にそろえる。
            const z = syncZoom();
            const top = Math.max(0, Math.round(root.getBoundingClientRect().top / z));
            const cur = parseInt(root.style.getPropertyValue('--ac-host-offset') || '0', 10) || 0;
            // 自分自身の高さを変えると rect.top も動きうるので、実際に変わったときだけ書く
            if (Math.abs(top - cur) >= 1) root.style.setProperty('--ac-host-offset', `${top}px`);
            const bottom = Math.round(hostBottomInset() / z);
            const curB = parseInt(root.style.getPropertyValue('--ac-host-bottom') || '0', 10) || 0;
            if (Math.abs(bottom - curB) >= 1) root.style.setProperty('--ac-host-bottom', `${bottom}px`);
        }

        // 再描画で elBody を作り直すため、そのままだと保存のたびに先頭へ飛ぶ。
        // 「岩崎さんを直す→隣の徳永さんを直す」のような連続操作で毎回スクロール
        // し直すのは実機でかなり使いにくいので、既定でスクロール位置を保つ。
        // 日付移動のように意図的に先頭へ戻したい場合だけ resetScroll を渡す。
        // いま画面上部に見えているものを覚えておく。
        // 日別区画そのものより、その中の現場カードのほうが「見ているもの」に近いので、
        // 画面の上端をまたいでいる要素のうち、いちばん内側(下端寄り)を選ぶ。
        function scrollAnchor() {
            if (isWide() || state.view === 'me') return null;
            const top = elBody.getBoundingClientRect().top;
            const selOf = (node) => (node.dataset.id
                ? `.ac-sched[data-id="${node.dataset.id}"]`
                : `.ac-daysec[data-date="${node.dataset.date}"]`);
            let straddling = null;
            let below = null;
            for (const node of elBody.querySelectorAll('.ac-sched, .ac-daysec')) {
                const r = node.getBoundingClientRect();
                if (r.bottom - top <= 8) continue;
                if (r.top - top <= 8) straddling = node;
                else if (!below) below = node;
            }
            const node = straddling || below;
            if (!node) return null;
            return { sel: selOf(node), offset: node.getBoundingClientRect().top - top };
        }
        function restoreAnchor(a) {
            if (!a) return;
            const node = elBody.querySelector(a.sel);
            if (!node) return;
            const top = elBody.getBoundingClientRect().top;
            elBody.scrollTop += (node.getBoundingClientRect().top - top) - a.offset;
        }

        function render(opts) {
            const keep = !(opts && opts.resetScroll);
            const prev = keep ? elBody.scrollTop : 0;
            const anchor = keep ? scrollAnchor() : null;
            // PCは月カレンダーと日別詳細が別々にスクロールするので、両方とも保つ。
            const prevCols = keep && isWide() ? {
                month: (elBody.querySelector('.ac-monthwrap') || {}).scrollTop || 0,
                day: (elBody.querySelector('.ac-day') || {}).scrollTop || 0,
            } : null;
            syncLayoutMode();
            renderHeader();
            syncHostOffset();
            syncHeaderHeight();
            elOffline.style.display = state.offline ? 'block' : 'none';
            elBody.innerHTML = '';
            if (state.view === 'me') {
                renderMine(elBody);
            } else if (isWide()) {
                renderMonth(elBody);
                elBody.append(makeSplitter());
                renderDay(elBody);
                reflowMonthIfNeeded();
            } else if (state.mobileMode === 'month') {
                // 月全体表示。画面をまるごと使えるぶん、1日のマスに入る予定も増える。
                renderMonth(elBody);
                reflowMonthIfNeeded();
            } else {
                renderTimeline(elBody);
            }
            if (prev > 0) elBody.scrollTop = prev;
            restoreAnchor(anchor);
            if (prevCols) {
                const mw = elBody.querySelector('.ac-monthwrap');
                const dw = elBody.querySelector('.ac-day');
                if (mw && prevCols.month) mw.scrollTop = prevCols.month;
                if (dw && prevCols.day) dw.scrollTop = prevCols.day;
            }
            if (state.view !== 'me') syncWeekStripVisibility();
        }

        // 月グリッドが画面外へ出たら、同じカレンダーが1週間ぶんに縮んで上部へ残る。
        // requestAnimationFrame はタブが非表示のときに止まるため、
        // スクロール量に追従できないことがある。単純な間引きにしておく。
        let stripTimer = null;
        // スクロール中の追従は1フレームに1回にまとめる。タイマーで間引くと
        // 描画のタイミングとずれて、指を動かしている最中に一瞬遅れて動いて見える。
        elBody.addEventListener('touchstart', () => {
            touchDown = true; scrollActive = true; lastUserTouchAt = Date.now();
            clearTimeout(scrollIdleTimer);
        }, { passive: true });
        const onTouchEnd = () => {
            touchDown = false; lastUserTouchAt = Date.now();
            clearTimeout(scrollIdleTimer);
            scrollIdleTimer = setTimeout(() => { scrollActive = false; }, SCROLL_IDLE_MS);
        };
        elBody.addEventListener('touchend', onTouchEnd, { passive: true });
        elBody.addEventListener('touchcancel', onTouchEnd, { passive: true });
        elBody.addEventListener('scroll', () => {
            markScrollActive();
            if (stripTimer) return;
            stripTimer = requestAnimationFrame(() => {
                stripTimer = null;
                syncWeekStripVisibility();
                onTimelineScroll();
            });
        }, { passive: true });

        // 「最下部で翌日へ切り替える」操作は、日別配置を縦に連続させたことで
        // 不要になったため廃止した(普通に下へスクロールすれば翌日、上で前日)。

        // 画面の回転・サイズ変更で「1セルに何件入るか」が変わるため、描画をやり直す。
        let resizeTimer = null;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                // 幅が変わってレイアウトが切り替わる場合は、月表示以外でも組み直す。
                const changed = syncLayoutMode();
                if (changed) lastGridTop = null;
                if (changed || state.view === 'month') render();
            }, 200);
        });
        // iOS Safariはスクロール中にツールバーが伸縮して表示領域の高さが変わる。
        // window.resize が飛ばないことがあるため visualViewport でも追従する。
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', () => {
                clearTimeout(resizeTimer);
                resizeTimer = setTimeout(() => { syncHostOffset(); syncHeaderHeight(); }, 120);
            });
        }

        // 2026-10-28 現場報告「配置を追加してから数時間後に開くと、追加する前の状態に戻っている」。
        // 開きっぱなしのタブ・ホーム画面のアプリを後で開き直すと、画面は昔の取得結果のままで、
        // その間に自分や他の人が登録・削除した内容が反映されていなかった(取り直す処理が無かった)。
        // その状態で追加すると、他の人が登録済みの同じ配置を重ねて登録してしまう原因にもなる。
        // 一定時間以上離れていた画面に戻ったときは、サーバーの最新に取り直す。
        const RESUME_STALE_MS = 30 * 1000;
        let hiddenAt = 0;
        let refreshingFromServer = false;
        async function refreshFromServer() {
            if (refreshingFromServer || writeBusy) return;
            // 入力中のシートがあるときは触らない(入力を消さない)。次に戻ったときに取り直す。
            if (root.querySelector('.ac-sheet')) return;
            refreshingFromServer = true;
            try {
                if (state.view === 'me') { await loadMine(); render(); return; }
                state.days.clear();
                if (!isWide() && state.mobileMode !== 'month') {
                    await rebuildTimeline(state.selected);
                } else {
                    await Promise.all([loadMonth(), loadDay()]);
                    render();
                }
            } catch (e) { fail(e); } finally { refreshingFromServer = false; }
        }
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) { hiddenAt = Date.now(); return; }
            if (hiddenAt && Date.now() - hiddenAt >= RESUME_STALE_MS) refreshFromServer();
            hiddenAt = 0;
        });
        // iOSのホーム画面アプリは、復帰時に visibilitychange が飛ばず pageshow だけのことがある。
        window.addEventListener('pageshow', (ev) => { if (ev.persisted) refreshFromServer(); });

        // 初期ロード。管理者かどうかはサーバーの判定(is_assignment_admin)を正とする。
        (async function init() {
            syncLayoutMode();
            await loadMonth();
            // 月の読み込みが一時的に失敗(データベースが混んでいて時間切れ等)したとき、すぐ「自分の予定」だけの
            // 表示へ落とすと、全員の配置が消えたように見える(2026-10-03 Shota指摘「配置カレンダーが自分の配置しか
            // 見れない」)。canEdit は月データを取得できたときだけ true になるので、失敗している間は間をあけて
            // 数回取り直し、それでもだめなときだけ従来どおり自分の予定へ切り替える。
            for (let attempt = 1; attempt <= 3 && !state.canEdit && state.offline; attempt += 1) {
                await new Promise((r) => { setTimeout(r, 2000 * attempt); });
                await loadMonth();
            }
            if (!state.canEdit && !ctx.defaultView) state.view = 'me';
            if (state.view === 'me') { await loadMine(); render(); return; }
            const initDate = state.selected;
            await loadDay();
            // 日別表示へ入ったときにすぐ出せるよう、選択日ぶんは手元に置いておく
            // (loadDayが取得した日付の枠へ入れている。取得に失敗したときだけ空の枠を用意する)。
            if (!state.days.has(initDate)) {
                state.days.set(initDate, { day: null, issues: null, confirmation: null, full: true });
            }
            state.tl.from = state.selected;
            state.tl.to = state.selected;
            focusDate(state.selected);
            // スマホ/タブレットは、開いた直後から「週表示 + その日の配置一覧」を見せる。
            // 月間カレンダーは上部バーから開く(PCは左右2カラムで月と日別を同時に出す)。
            render();
            syncWeekStripVisibility();
            if (isWide()) return;
            // 前後の日を読んでいる最中に利用者が操作した場合は、
            // 起動処理の最後で位置を戻さない(押した操作を上書きしない)。
            const navAtStart = tlNavCount;
            const initAt = Date.now();
            await extendTimeline(1);
            await extendTimeline(1);
            await extendTimeline(-1);
            // 読み込み中に利用者が指でスクロールしていた場合は戻さない(下へ動かした位置が
            // 数秒後に元へ引き戻される原因になっていた)。
            if (tlNavCount === navAtStart && lastUserTouchAt < initAt) goToDaySection(state.selected, false);
        })();

        return {
            refresh: () => Promise.all([loadMonth(), loadDay()]).then(render),
            goToDate: jumpTo,
            destroy: () => { root.innerHTML = ''; root.classList.remove('ac-root'); },
        };
    }

    window.AssignmentCalendar = { mount };
})();
