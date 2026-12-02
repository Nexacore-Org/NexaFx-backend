import { GraphQLString } from 'graphql';
import { GraphQLISODateTime } from '@nestjs/graphql';

describe('GraphQL date field serialization', () => {
  const sample = new Date('2026-01-01T00:00:00.000Z');

  it('GraphQLString serializes Date as epoch-millisecond strings (graphql 17)', () => {
    expect(GraphQLString.serialize(sample)).toBe('1767225600000');
  });

  it('GraphQLISODateTime serializes Date as ISO-8601', () => {
    expect(GraphQLISODateTime.serialize(sample)).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });
});
