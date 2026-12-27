import { describe, expect, it } from 'vitest';

import {
    decodeDatabaseName, encodeDatabaseJson, encodeDatabaseName, encodeDatabaseParameter, encodeRecordNames
} from './utils';

describe('utils', () => {
    describe('encodeDatabaseJson', () => {
        it('replaces NULL(\\u0000) characters for blank space', () => {
            expect(encodeDatabaseJson({
                a: '\u0000',
                b: 'b',
                c: 1,
            })).to.equal(JSON.stringify({
                a: ' ',
                b: 'b',
                c: 1,
            }));
        });

        it('replaces zero bytes in keys and nested values', () => {
            expect(encodeDatabaseJson({ 'k\0': [{ 'n\0m': 'x\0\0y' }] })).to.equal('{"k ":[{"n m":"x  y"}]}');
        });

        it('keeps text that spells out an escape sequence, after any number of backslashes', () => {
            for (const text of ['\\u0000', '\\\\u0000', '\\\\\\u0000', '\\ud800', 'C:\\ud8\\u0000\\']) {
                expect(JSON.parse(encodeDatabaseJson({ [text]: text }))).to.deep.equal({ [text]: text });
            }

            expect(JSON.parse(encodeDatabaseJson('\\u0000\0\\\0'))).to.equal('\\u0000 \\ ');
        });

        it('replaces a surrogate without its pair and keeps a pair', () => {
            expect(encodeDatabaseJson('a\ud800b\udc00c')).to.equal('"a\ufffdb\ufffdc"');
            expect(encodeDatabaseJson('\u{1f600}')).to.equal('"\u{1f600}"');
        });
    });

    describe('encodeDatabaseParameter', () => {
        it('replaces zero bytes in text and in arrays of any depth', () => {
            expect(encodeDatabaseParameter('a\0b')).to.equal('a b');
            expect(encodeDatabaseParameter([1, 'a\0', ['\0b', null]])).to.deep.equal([1, 'a ', [' b', null]]);
        });

        it('returns a value with nothing to replace as is', () => {
            const values = ['\\u0000', 1, null, undefined, ['x'], Buffer.from([0])];

            expect(encodeDatabaseParameter(values)).to.equal(values);
        });

        it('does not change the array it is given', () => {
            const values = ['a\0'];

            encodeDatabaseParameter(values);

            expect(values).to.deep.equal(['a\0']);
        });
    });

    describe('encodeDatabaseName', () => {
        const alphabet = '.12345abcdefghijklmnopqrstuvwxyz';

        it('keeps names of up to 12 characters', () => {
            for (const name of ['', 'a', 'abcdefghijkl', 'eosio.token']) {
                expect(encodeDatabaseName(name)).to.equal(name);
                expect(decodeDatabaseName(name)).to.equal(name);
            }
        });

        it('gives every name of 13 characters its own 12-character form', () => {
            const stored = new Set<string>();

            for (const twelfth of alphabet) {
                for (const thirteenth of alphabet.slice(1, 16)) {
                    const name = 'abcdefghijk' + twelfth + thirteenth;
                    const encoded = encodeDatabaseName(name);

                    expect(encoded).to.have.lengthOf(12);
                    expect(decodeDatabaseName(encoded)).to.equal(name);
                    stored.add(encoded);
                }
            }

            expect(stored.size).to.equal(32 * 15);
        });

        it('keeps text of 13 characters that is not a name', () => {
            expect(encodeDatabaseName('Hello, world!')).to.equal('Hello, world!');
        });
    });

    describe('encodeRecordNames', () => {
        it('replaces only the name fields', () => {
            const record = {
                collection_name: 'abcdefghijklj', memo: 'abcdefghijklj', category: 'short', new_author: 'abcdefghijklj', newauthor: 'abcdefghijklj'
            };

            encodeRecordNames(record);

            expect(record).to.deep.equal({
                collection_name: encodeDatabaseName('abcdefghijklj'), memo: 'abcdefghijklj', category: 'short',
                new_author: encodeDatabaseName('abcdefghijklj'), newauthor: encodeDatabaseName('abcdefghijklj')
            });
            expect(() => encodeRecordNames(null)).to.not.throw();
        });
    });
});
