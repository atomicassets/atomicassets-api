import 'mocha';
import { expect } from 'chai';
import { deserializeUInt, parseJsonObject, serializeUInt } from './binary';
import { deserializeEosioName, serializeEosioName } from './eosio';

describe('binary utility', () => {
    it('uint serialization', async () => {
        const unsignedNumber = BigInt(0xFF00_0000);
        const signedNumber = BigInt(-16777216);

        expect(serializeUInt(unsignedNumber, 4).toString(10)).to.equal(signedNumber.toString(10));
        expect(deserializeUInt(signedNumber, 4).toString(10)).to.equal(unsignedNumber.toString(10));
    });

    it('eosio name serialization', async () => {
        expect(serializeEosioName('eosio').toString()).to.equal('15347797');
        expect(deserializeEosioName('15347797').toString()).to.equal('eosio');

        expect(serializeEosioName('eosio.token').toString()).to.equal('46868006049558613');
        expect(deserializeEosioName('46868006049558613').toString()).to.equal('eosio.token');

        expect(serializeEosioName('pinknetworkx').toString()).to.equal('-3395250964074485845');
        expect(deserializeEosioName('-3395250964074485845').toString()).to.equal('pinknetworkx');
    });

    it('parses json text into an object', () => {
        expect(parseJsonObject('{"a":[1]}')).to.deep.equal({ a: [1] });

        for (const text of ['null', '1', '"text"', 'no json', '']) {
            expect(parseJsonObject(text), text).to.deep.equal({});
        }
    });

    it('gives an empty object for very deep json', () => {
        const nested = (depth: number): string => '{"a":' + '['.repeat(depth - 1) + ']'.repeat(depth - 1) + '}';
        const brackets = { a: '[{"'.repeat(5000) };

        expect(parseJsonObject(nested(1000))).to.have.property('a');
        expect(parseJsonObject(nested(20000))).to.deep.equal({});
        expect(parseJsonObject(JSON.stringify(brackets))).to.deep.equal(brackets);
    });
});
