import 'mocha';
import { expect } from 'chai';
import { filterQueryArgs } from './validation';
import { ApiError } from '../error';
import { toInt } from '../../utils';
import { encodeDatabaseName } from '../../filler/utils';

describe('filterQueryArgs', () => {

    it('removes values that are not defined in the filter', async () => {
        const result = await filterQueryArgs({a: 1, b: 2} as any, {a: {type: 'string'}});

        expect(Object.keys(result)).to.deep.equal(['a']);
    });

    it('returns the default value when the value is null', async () => {
        const result = await filterQueryArgs({a: null}, {a: {type: 'string', default: 1}});

        expect(result.a).to.equal(1);
    });

    it('returns the default value when the value is undefined', async () => {
        const result = await filterQueryArgs({a: undefined}, {a: {type: 'string', default: 1}});

        expect(result.a).to.equal(1);
    });

    it('returns the default value for arrays when the value is an empty string', async () => {
        const result = await filterQueryArgs({a: ''}, {a: {type: 'string[]', default: [1]}});

        expect(result.a).to.deep.equal([1]);
    });

    it('returns an empty array for arrays when the value is an empty string', async () => {
        const result = await filterQueryArgs({a: ''}, {a: {type: 'string[]'}});

        expect(result.a).to.deep.equal([]);
    });

    it('returns an empty array for arrays when the value is not set', async () => {
        const result = await filterQueryArgs({}, {a: {type: 'int[]'}});

        expect(result.a).to.deep.equal([]);
    });

    it('throws error when value is not in allowedValues', async () => {
        try {
            await filterQueryArgs({a: 'A'}, {a: {type: 'string', allowedValues: ['a']}});
            expect.fail();
        } catch (e) {
            expect(e).to.be.instanceof(ApiError);
            expect(e.code).to.equal(400);
            expect(e.message).to.equal('Invalid value for parameter a');
        }
    });

    it('throws error when array value is not in allowedValues', async () => {
        try {
            await filterQueryArgs({a: 'b'}, {a: {type: 'int[]', allowedValues: ['B']}});
            expect.fail();
        } catch (e) {
            expect(e.message).to.equal('Invalid value for parameter a');
            expect(e).to.be.instanceof(ApiError);
            expect(e.code).to.equal(400);
        }
    });

    it('throws error when array value is not valid', async () => {
        for (const value of ['a', '1,a', '1,,2']) {
            try {
                await filterQueryArgs({a: value}, {a: {type: 'int[]'}});
                expect.fail();
            } catch (e) {
                expect(e.message).to.equal('Invalid value for parameter a');
                expect(e).to.be.instanceof(ApiError);
                expect(e.code).to.equal(400);
            }
        }
    });

    it('allows valid values that are in allowedValues', async () => {
        for (const value of ['a']) {
            const {a} = await filterQueryArgs({a: value}, {a: {type: 'string', allowedValues: ['a']}});
            expect(a).to.deep.equal(value);
        }
    });

    describe('int type', () => {

        it('allows valid int values', async () => {
            for (const value of ['1', '9223372036854775807', '-1']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'int'}});
                expect(a).to.deep.equal(toInt(value));
            }
        });

        it('allows valid array int values', async () => {
            for (const value of ['1,9223372036854775807,-1']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'int[]'}});
                expect(a).to.deep.equal(value.split(',').map(toInt));
            }
        });

        it('throws errors for invalid int values', async () => {
            for (const value of ['a', '1.1', '1a']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'int'}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

        it('throws error when int values are out of bounds', async () => {
            for (const value of ['1', '4']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'int', min: 2, max: 3}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('string type', () => {

        it('allows valid string values', async () => {
            for (const value of ['a']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'string'}});
                expect(a).to.deep.equal(value);
            }
        });

        it('allows valid array string values', async () => {
            for (const value of ['a,2']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'string[]'}});
                expect(a).to.deep.equal(value.split(','));
            }
        });

        it('throws error when string values are out of bounds', async () => {
            for (const value of ['a', 'abcd']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'string', min: 2, max: 3}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('float type', () => {

        it('allows valid float values', async () => {
            for (const value of ['0.1', '1', '1.1', '-0.1']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'float'}});
                expect(a).to.deep.equal(parseFloat(value));
            }
        });

        it('allows valid array float values', async () => {
            for (const value of ['0.1,1,1.1,-0.1']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'float[]'}});
                expect(a).to.deep.equal(value.split(',').map(parseFloat));
            }
        });

        it('throws errors for invalid float values', async () => {
            for (const value of ['a', '..1', '1a', '1..']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'float'}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

        it('throws error when float values are out of bounds', async () => {
            for (const value of ['1.3', '3.5']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'float', min: 1.4, max: 3.4}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('bool type', () => {

        for (const value of [true, 'true', false, 'false']) {
            it(`parses ${JSON.stringify(value)} instead of using the opposite default`, async () => {
                const expected = value === true || value === 'true';
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'bool', default: !expected}});
                expect(a).to.equal(expected);
            });
        }

        it('preserves defaults for omitted, empty and unsupported non-string inputs', async () => {
            for (const value of [undefined, null, '', 'empty', 0, 1, {}, [], ['true']]) {
                for (const defaultValue of [undefined, false, true]) {
                    const {a} = await filterQueryArgs({a: value}, {a: {type: 'bool', default: defaultValue}});
                    expect(a).to.equal(defaultValue);
                }
            }
            expect(await filterQueryArgs({}, {a: {type: 'bool', default: false}})).to.deep.equal({a: false});
        });

        it('keeps native booleans on other filter types on their existing default path', async () => {
            for (const value of [true, false]) {
                expect(await filterQueryArgs({a: value}, {a: {type: 'string', default: 'default'}}))
                    .to.deep.equal({a: 'default'});
                expect(await filterQueryArgs({a: value}, {a: {type: 'bool[]'}}))
                    .to.deep.equal({a: []});
            }
        });

        it('allows valid bool values', async () => {
            for (const value of ['true', '1', 'false', '0']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'bool'}});
                expect(a).to.deep.equal(['true', '1'].includes(value));
            }
        });

        it('allows valid array bool values', async () => {
            const {a} = await filterQueryArgs({a: 'true,1,false,0'}, {a: {type: 'bool[]'}});

            expect(a).to.deep.equal([true, true, false, false]);
        });

        it('throws errors for invalid bool values', async () => {
            for (const value of ['a', 'FALSE', 'TRUE', '2']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'bool'}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('name type', () => {

        it('allows valid name values', async () => {
            for (const value of ['a', '12345.abcdezj', encodeDatabaseName('12345.abcdezj')]) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'name'}});
                expect(a).to.deep.equal(value);
            }
        });

        it('allows valid array name values', async () => {
            for (const value of ['a,12345.abcdezj']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'name[]'}});
                expect(a).to.deep.equal(value.split(','));
            }
        });

        it('throws errors for invalid name values', async () => {
            for (const value of ['6', '12345.abcdezz', '12345.abcdezja', '\u4e00', '12345.abcde\u5000']) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'name'}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('id type', () => {

        it('allows valid id values', async () => {
            for (const value of ['123', 'null', '9223372036854775807', '-9223372036854775808']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'id'}});
                expect(a).to.deep.equal(value);
            }
        });

        it('allows valid array name values', async () => {
            for (const value of ['123,null,9223372036854775807']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'id[]'}});
                expect(a).to.deep.equal(value.split(','));
            }
        });

        it('returns the canonical decimal string for a non-null id', async () => {
            const cases: [string, string][] = [['007', '7'], ['-0', '0'], ['NULL', 'null']];
            for (const [value, expected] of cases) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'id'}});
                expect(a).to.equal(expected);
            }
        });

        it('throws errors for invalid id values', async () => {
            for (const value of [
                '1e9', 'a', '9223372036854775808', '-9223372036854775809',
                '99999999999999999999999999999999999999999999999999999999999999999999999999',
            ]) {
                try {
                    await filterQueryArgs({a: value}, {a: {type: 'id'}});
                    expect.fail();
                } catch (e) {
                    expect(e.message).to.equal('Invalid value for parameter a');
                    expect(e).to.be.instanceof(ApiError);
                    expect(e.code).to.equal(400);
                }
            }
        });

    });

    describe('bigint type', () => {

        it('allows integers inside the Postgres bigint range as strings', async () => {
            for (const value of ['0', '1', '-1', '1099511627776', '9223372036854775807', '-9223372036854775808']) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'bigint'}});
                expect(a).to.equal(value);
            }
        });

        it('returns the canonical decimal form of an integer', async () => {
            for (const [value, canonical] of [['007', '7'], ['00', '0'], ['-0', '0'], ['-007', '-7']]) {
                const {a} = await filterQueryArgs({a: value}, {a: {type: 'bigint'}});
                expect(a).to.equal(canonical);
            }
        });

        it('throws errors for values a bigint column refuses', async () => {
            // The type accepts the range ends, so each refusal below comes
            // from the bigint validator and not from a missing type.
            const {low, high} = await filterQueryArgs(
                {low: '-9223372036854775808', high: '9223372036854775807'},
                {low: {type: 'bigint'}, high: {type: 'bigint'}}
            );
            expect([low, high]).to.deep.equal(['-9223372036854775808', '9223372036854775807']);

            for (const value of [
                'favicon.ico', 'HEAD', 'historypage.js', 'NewWindow_2_all.js', 'null', '1e9', '1.5',
                '9223372036854775808', '-9223372036854775809', '99999999999999999999',
            ]) {
                const error = await filterQueryArgs({a: value}, {a: {type: 'bigint'}}).then(() => null, (e) => e);

                expect(error, value).to.be.instanceof(ApiError);
                expect(error.message).to.equal('Invalid value for parameter a');
                expect(error.code).to.equal(400);
            }
        });

    });
});
