const REPLACED_JSON = /\\(?:\\|u0000|ud[89a-f][0-9a-f]{2})/g;

/**
 * JSON text without zero bytes and unpaired surrogates. A zero byte becomes a
 * space and the surrogate becomes the replacement character. An escaped
 * backslash is matched as a pair, so text that spells out such an escape
 * sequence stays as it is.
 */
export function encodeDatabaseJson(obj: any): string {
    const json = JSON.stringify(obj);

    if (!json.includes('\\u0000') && !json.includes('\\ud')) {
        return json;
    }

    return json.replace(REPLACED_JSON, match => {
        if (match === '\\\\') {
            return match;
        }

        return match === '\\u0000' ? ' ' : '\ufffd';
    });
}

/**
 * Query parameter with text in its stored form, without zero bytes. A value
 * with nothing to replace is returned as is, so the usual cost is one scan.
 */
export function encodeDatabaseParameter(value: any): any {
    if (typeof value === 'string') {
        return value.includes('\0') ? value.replaceAll('\0', ' ') : value;
    }

    if (!Array.isArray(value)) {
        return value;
    }

    let result = value;

    for (let i = 0; i < value.length; i++) {
        const encoded = encodeDatabaseParameter(value[i]);

        if (encoded !== value[i]) {
            if (result === value) {
                result = [...value];
            }

            result[i] = encoded;
        }
    }

    return result;
}

const NAME_ALPHABET = '.12345abcdefghijklmnopqrstuvwxyz';
const LONG_NAME = /^[.1-5a-z]{12}[1-5a-j]$/;
const STORED_LONG_NAME = /^[.1-5a-z]{11}[\u4e00-\u4fff]$/;
const LONG_NAME_OFFSET = 0x4e00;

/**
 * Stored form of a collection, category, oracle pair or new author name. The
 * last two characters of a 13-character name are packed into one, which keeps
 * different names different. Shorter names are returned as they are.
 */
export function encodeDatabaseName(name: string): string {
    if (typeof name !== 'string' || name.length !== 13 || !LONG_NAME.test(name)) {
        return name;
    }

    const packed = NAME_ALPHABET.indexOf(name[11]) * 16 + NAME_ALPHABET.indexOf(name[12]);

    return name.slice(0, 11) + String.fromCharCode(LONG_NAME_OFFSET + packed);
}

export function decodeDatabaseName(name: string): string {
    if (!STORED_LONG_NAME.test(name)) {
        return name;
    }

    const packed = name.charCodeAt(11) - LONG_NAME_OFFSET;

    return name.slice(0, 11) + NAME_ALPHABET[packed >> 4] + NAME_ALPHABET[packed & 15];
}

const NAME_FIELDS = ['collection_name', 'collection', 'category', 'new_author', 'newauthor'];

/** Replaces the names of a decoded action or table row by their stored form. */
export function encodeRecordNames(record: any): void {
    if (record === null || typeof record !== 'object') {
        return;
    }

    for (const field of NAME_FIELDS) {
        if (typeof record[field] === 'string' && record[field].length === 13) {
            record[field] = encodeDatabaseName(record[field]);
        }
    }
}
