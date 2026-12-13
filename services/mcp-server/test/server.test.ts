import {
  connect,
  EDITOR,
  fakeServices,
  GUIDELINES,
  IDS,
  REVIEW,
  resultJson,
  resultText,
  VIEWER,
} from './support';

describe('MCP tools', () => {
  it('lists the read-only tools, with analytics and reviews only for editors', async () => {
    const { fetch } = fakeServices();
    const editor = await connect(EDITOR, fetch);
    const viewer = await connect(VIEWER, fetch);

    const editorTools = (await editor.listTools()).tools;
    expect(editorTools.map((tool) => tool.name).sort()).toEqual([
      'get_title',
      'get_title_analytics',
      'get_top_playback_errors',
      'list_review_queue',
      'search_catalog',
      'semantic_search',
    ]);
    expect(editorTools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);

    const viewerTools = (await viewer.listTools()).tools.map((tool) => tool.name);
    expect(viewerTools).not.toContain('get_title_analytics');
    expect(viewerTools).not.toContain('list_review_queue');
    expect(viewerTools).toHaveLength(3);
  });

  it('publishes JSON schemas for the tool inputs', async () => {
    const client = await connect(EDITOR, fakeServices().fetch);
    const tools = (await client.listTools()).tools;
    const search = tools.find((tool) => tool.name === 'search_catalog');
    expect(search?.inputSchema).toMatchObject({
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' } },
      required: ['query'],
    });
  });

  it('searches the catalog as the calling user', async () => {
    const services = fakeServices();
    const client = await connect(VIEWER, services.fetch);

    const result = await client.callTool({
      name: 'search_catalog',
      arguments: { query: 'orbit', limit: 5 },
    });

    expect(result.isError).toBeFalsy();
    expect(resultJson(result)).toEqual({
      items: [
        expect.objectContaining({ id: IDS.heist, name: 'Orbit Heist', genres: ['thriller'] }),
      ],
    });
    const call = services.calls[0];
    expect(call?.url.pathname).toBe('/titles/search');
    expect(call?.url.searchParams.get('q')).toBe('orbit');
    expect(call?.url.searchParams.get('limit')).toBe('5');
    // The internal token names the MCP caller, so the catalog applies their role.
    expect(call?.principal).toMatchObject({ userId: VIEWER.userId, roles: ['viewer'] });
  });

  it('returns full title detail with a resource link', async () => {
    const client = await connect(EDITOR, fakeServices().fetch);
    const result = await client.callTool({ name: 'get_title', arguments: { titleId: IDS.cozy } });

    expect(resultJson(result)).toMatchObject({
      id: IDS.cozy,
      synopsis: 'Teacup Mysteries: the long synopsis.',
      cast: [{ name: 'A. Actor', role: 'Lead' }],
      resourceUri: `streampilot://titles/${IDS.cozy}`,
    });
  });

  it('reports a missing title as a tool error the model can read', async () => {
    const client = await connect(EDITOR, fakeServices().fetch);
    const result = await client.callTool({
      name: 'get_title',
      arguments: { titleId: IDS.missing },
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('TITLE_NOT_FOUND: No such title');
  });

  it('rejects arguments that fail the schema before calling any service', async () => {
    const services = fakeServices();
    const client = await connect(EDITOR, services.fetch);

    const result = await client.callTool({
      name: 'get_title',
      arguments: { titleId: 'not-a-uuid' },
    });

    expect(result.isError).toBe(true);
    expect(services.calls).toHaveLength(0);
  });

  it('joins semantic hits with catalog titles and drops unpublished ones', async () => {
    const services = fakeServices();
    const client = await connect(EDITOR, services.fetch);

    const result = await client.callTool({
      name: 'semantic_search',
      arguments: { query: 'gentle small-town mystery' },
    });

    expect(resultJson(result)).toEqual({
      items: [
        expect.objectContaining({
          id: IDS.cozy,
          name: 'Teacup Mysteries',
          matchedBy: ['VECTOR'],
          why: 'A gentle mystery.',
        }),
      ],
    });
    expect(services.calls[0]?.body).toEqual({ query: 'gentle small-town mystery', limit: 8 });
    expect(services.calls[1]?.url.searchParams.get('ids')).toBe(`${IDS.cozy},${IDS.gone}`);
  });

  it('passes analytics windows through to the catalog', async () => {
    const services = fakeServices();
    const client = await connect(EDITOR, services.fetch);

    const perTitle = await client.callTool({
      name: 'get_title_analytics',
      arguments: { titleId: IDS.heist, days: 14 },
    });
    const top = await client.callTool({
      name: 'get_top_playback_errors',
      arguments: { days: 3 },
    });

    expect(resultJson(perTitle)).toEqual({ path: `/analytics/titles/${IDS.heist}`, days: 14 });
    expect(resultJson(top)).toEqual({ path: '/analytics/top-errors', days: 3 });
    expect(services.calls[1]?.url.searchParams.get('limit')).toBe('5');
  });

  it('lists open reviews from the workflow service as the calling editor', async () => {
    const services = fakeServices();
    const client = await connect(EDITOR, services.fetch);

    const result = await client.callTool({ name: 'list_review_queue', arguments: {} });

    expect(resultJson(result)).toEqual({ items: [REVIEW] });
    expect(services.calls[0]?.url.href).toBe('http://workflow.test/reviews');
    expect(services.calls[0]?.principal.userId).toBe(EDITOR.userId);
  });

  it('turns a failing service into DEPENDENCY_UNAVAILABLE without leaking details', async () => {
    const services = fakeServices({
      'GET http://catalog.test/titles/search': () => new Response('boom: db down', { status: 500 }),
    });
    const client = await connect(EDITOR, services.fetch);

    const result = await client.callTool({ name: 'search_catalog', arguments: { query: 'x' } });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('DEPENDENCY_UNAVAILABLE: The catalog service is unavailable');
  });

  it('treats a network failure the same way', async () => {
    const failing = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    const client = await connect(EDITOR, failing);

    const result = await client.callTool({ name: 'semantic_search', arguments: { query: 'x' } });

    expect(resultText(result)).toBe('DEPENDENCY_UNAVAILABLE: The ai service is unavailable');
  });
});

describe('MCP resources', () => {
  it('lists the guideline documents and both templates', async () => {
    const client = await connect(VIEWER, fakeServices().fetch);

    const resources = (await client.listResources()).resources;
    expect(resources.map((resource) => resource.uri)).toEqual([
      'streampilot://guidelines/maturity-ratings',
      'streampilot://guidelines/metadata-style',
    ]);
    expect(resources[0]).toMatchObject({ title: 'Maturity ratings', mimeType: 'text/markdown' });

    const templates = (await client.listResourceTemplates()).resourceTemplates;
    expect(templates.map((template) => template.uriTemplate).sort()).toEqual([
      'streampilot://guidelines/{name}',
      'streampilot://titles/{id}',
    ]);
  });

  it('reads a guideline as markdown', async () => {
    const client = await connect(VIEWER, fakeServices().fetch);
    const result = await client.readResource({ uri: 'streampilot://guidelines/metadata-style' });

    expect(result.contents).toEqual([
      {
        uri: 'streampilot://guidelines/metadata-style',
        mimeType: 'text/markdown',
        text: GUIDELINES[1]?.text,
      },
    ]);
  });

  it('reads a title as JSON', async () => {
    const client = await connect(VIEWER, fakeServices().fetch);
    const result = await client.readResource({ uri: `streampilot://titles/${IDS.heist}` });

    const content = result.contents[0] as { mimeType: string; text: string };
    expect(content.mimeType).toBe('application/json');
    expect(JSON.parse(content.text)).toMatchObject({ id: IDS.heist, name: 'Orbit Heist' });
  });

  it('answers resource-not-found for unknown titles, bad ids and unknown documents', async () => {
    const services = fakeServices();
    const client = await connect(VIEWER, services.fetch);

    for (const uri of [
      `streampilot://titles/${IDS.missing}`,
      'streampilot://titles/not-a-uuid',
      'streampilot://guidelines/nope',
    ]) {
      await expect(client.readResource({ uri })).rejects.toThrow(/not found/i);
    }
    // The malformed id never reached the catalog.
    expect(services.calls.map((call) => call.url.pathname)).toEqual([
      `/titles/${IDS.missing}`,
      '/guidelines/nope',
    ]);
  });

  it('completes guideline names', async () => {
    const client = await connect(VIEWER, fakeServices().fetch);
    const result = await client.complete({
      ref: { type: 'ref/resource', uri: 'streampilot://guidelines/{name}' },
      argument: { name: 'name', value: 'ma' },
    });

    expect(result.completion.values).toEqual(['maturity-ratings']);
  });
});
