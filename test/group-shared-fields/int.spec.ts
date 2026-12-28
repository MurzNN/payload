import type { Payload } from 'payload'

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'

import { describe } from '../__helpers/int/vitest.js'
import { initPayloadInt } from '../__helpers/shared/initPayloadInt.js'
import { peopleSlug } from './shared.js'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

describe('group shared fields', { db: 'mongo' }, () => {
  let payload: Payload
  const createdIDs: string[] = []

  beforeAll(async () => {
    ;({ payload } = await initPayloadInt(dirname))
  })

  afterEach(async () => {
    for (const id of createdIDs) {
      await payload.delete({ id, collection: peopleSlug })
    }
    createdIDs.length = 0
  })

  afterAll(async () => {
    await payload.destroy()
  })

  it('should create a document when a group shares its fields array with an array field', async () => {
    const doc = await payload.create({
      collection: peopleSlug,
      data: {
        address: {
          countryCode: 'AM',
        },
      },
    })

    createdIDs.push(doc.id)

    expect(doc.address?.countryCode).toBe('AM')
  })
})
