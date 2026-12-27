import {parseMoneyMinor} from './money-minor';

export type Billing = 'once' | 'monthly' | 'term';
export type ServiceDraft = {
    service_name: string; starts_on: string; billing: Billing; months: string;
    rate: string; currency: string;
};
export type ServiceTerm = {
    order_id: string; root_id: string; billing: Billing; service_name: string; starts_on: string;
    months: number; unit_minor: number; period_no: number;
};

// Each anniversary is calculated from the original date. A short February
// must not move a January 31 agreement to the 28th of every following month.
export function serviceDate(start: string, months: number, previousDay = false) {
    if (!/^\d{4}-\d\d-\d\d$/.test(start) || !Number.isInteger(months)) throw Error('Choose a valid service date.');
    const [year, month, day] = start.split('-').map(Number);
    if (year < 1900 || year > 9998 || new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0,10) !== start)
        throw Error('Choose a valid service date.');
    const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
    const date = new Date(Date.UTC(year, month - 1 + months, Math.min(day, last) - Number(previousDay)));
    if (date.getUTCFullYear() > 9999) throw Error('Choose an earlier start date.');
    return date.toISOString().slice(0,10);
}

export function serviceQuote(draft: ServiceDraft) {
    const {billing, starts_on} = draft;
    if (!['once','monthly','term'].includes(billing)) throw Error('Choose a billing option.');
    const months = billing === 'once' ? 1 : Number(draft.months);
    if (!Number.isInteger(months) || months < 1 || months > 120) throw Error('Enter 1 to 120 whole months.');
    const unit_minor = parseMoneyMinor(draft.rate);
    const total = months * unit_minor;
    const invoice = billing === 'term' ? total : unit_minor;
    if (invoice > 1_000_000_000_000) throw Error('Order exceeds the payment limit.');
    const currency = typeof draft.currency === 'string' ? draft.currency.trim().toUpperCase() : '';
    if (!/^[A-Z]{3}$/.test(currency)) throw Error('Enter a three-letter currency.');
    const end = serviceDate(starts_on, months, true);
    return {billing, starts_on, months, unit_minor, currency, invoice, total, end};
}

export function serviceRequest(body: any, uuid: (v: unknown) => boolean) {
    const {request_id,contact_id,seller_id} = body;
    if (![request_id,contact_id,seller_id].every(uuid)) throw Error('Choose a client and selling staff.');
    const base = {request_id, contact_id, seller_id};
    if (body.root_id != null) {
        if (!uuid(body.root_id) || !Number.isInteger(body.period_no) || body.period_no < 2 || body.period_no > 120)
            throw Error('Choose a valid subscription month.');
        return {...base, root_id:body.root_id, period_no:body.period_no};
    }
    const service_name = typeof body.service_name === 'string' ? body.service_name.trim() : '';
    if (!service_name || service_name.length > 300) throw Error('Enter a service description of up to 300 characters.');
    const {billing,starts_on,months,unit_minor,currency} = serviceQuote(body);
    return {...base,service_name,billing,starts_on,months,unit_minor,currency};
}
