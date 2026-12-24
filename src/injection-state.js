import { calendarDate } from './story-metadata.js?v=1.27.77';
import { isLongTimeJump } from './summary-source.js?v=1.27.77';

// Source order, not the maximum year, determines the latest point on a timeline.
// A dated observation is still evidence, not proof a task expired or was completed.
export function pastStateSelector(summaries, latest) {
    const jump = summaries.reduce((floor, row) => isLongTimeJump(row.timelineJump || row.transitionEvidence)
        ? Math.max(floor, row.floor) : floor, -1);
    const today = calendarDate(latest?.time);
    return row => {
        if (row.manual || row.playerCorrection || row.category === 'milestone') return false;
        const text = row.key + ' ' + row.value;
        // A time-bound progress report can be stale even without a settlement.
        // Keep the obligation and its conditions, without declaring completion.
        if (row.kind !== 'state' && !(row.kind === 'thread' && row.lifetime === 'temporary'
            && /今天|明天|今日|明日|当日|当天|今晚|明早|尚未到岗|尚未到场/u.test(text))) return false;
        const transient = row.lifetime === 'temporary' || /尚未|目前|等待|当前|暂时|刚会|现任|如今/u.test(text);
        const dated = /年龄|年纪|职务|职位|就读|发育|语言能力|\bage\b/iu.test(row.key)
            || ['identity', 'profile'].includes(row.category) && /[零〇一二两三四五六七八九十百\d]岁(?=零|半|[，。；]|$)/u.test(row.value);
        if (!transient && !dated) return false;
        if (row.sourceFloor < jump) return true;
        const day = calendarDate(row.sourceStoryTime || row.sourceStoryEndTime);
        return Boolean(today && day && row.sourceFloor < latest.floor
            && (transient ? day.getTime() !== today.getTime() : day.getUTCFullYear() !== today.getUTCFullYear()));
    };
}

// Match a summary and its aggregate echo only on the same evidence and scope.
// Never use fuzzy text similarity to combine knowledge, conditions or permissions.
export function mergeStateRows(rows) {
    const groups = new Map(), result = [];
    for (const row of rows) {
        const source = row.evidenceSourceId || row.sourceId;
        if (!source || row.manual || row.playerEstablished || row.playerCorrection || row.kind !== 'state'
            || row.condition || row.acquisition === 'pending' || row.value.length < 4) {
            result.push(row);
            continue;
        }
        const scope = JSON.stringify([source, row.sourceFloor, row.sourceStoryTime, row.sourceStoryStartTime,
            row.sourceStoryEndTime, row.entity, (row.actors ?? []).join('、'), row.category, row.lifetime, row.status, row.acquisition]);
        if (!groups.has(scope)) groups.set(scope, []);
        const group = groups.get(scope);
        const match = group.find(index => {
            const other = result[index];
            if (other.value === row.value) return true;
            if (!['identity', 'profile'].includes(row.category) || Boolean(row.aggregate) === Boolean(other.aggregate)) return false;
            const [short, long] = row.value.length < other.value.length ? [row, other] : [other, row];
            return long.value.startsWith(short.value)
                && /^[，；。](?!但|却|而|仅|除|只|并非|前提|条件|如果|除非|否则)/u.test(long.value.slice(short.value.length));
        });
        if (match === undefined) {
            group.push(result.length);
            result.push(row);
            continue;
        }
        const other = result[match];
        const key = other.key.split(' / ').includes(row.key) ? other.key : other.key + ' / ' + row.key;
        result[match] = { ...(other.value.length >= row.value.length ? other : row), key };
    }
    return result;
}
