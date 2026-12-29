const common = {
  entityId: { type: 'keyword' },
  sourceRevision: { type: 'long' },
  indexRevision: { type: 'long' },
  active: { type: 'boolean' },
  deleted: { type: 'boolean' },
};

const SCHEMA_VERSION = 2;

const station = {
  dynamic: 'strict',
  properties: {
    ...common,
    code: { type: 'keyword' },
    name: { type: 'search_as_you_type' },
    city: { type: 'text' },
    cityKey: { type: 'keyword' },
    state: { type: 'keyword' },
    timezone: { type: 'keyword' },
  },
};
const train = {
  dynamic: 'strict',
  properties: {
    ...common,
    trainNumber: { type: 'keyword' },
    name: { type: 'text' },
    trainType: { type: 'keyword' },
  },
};
const schedule = {
  dynamic: 'strict',
  properties: {
    ...common,
    trainId: { type: 'keyword' },
    trainNumber: { type: 'keyword' },
    trainName: { type: 'text' },
    trainType: { type: 'keyword' },
    scheduleVersion: { type: 'integer' },
    classCodes: { type: 'keyword' },
    originTimezone: { type: 'keyword' },
    originClock: { type: 'keyword' },
    runningDays: { type: 'integer' },
    validFrom: { type: 'date', format: 'strict_date' },
    validUntil: { type: 'date', format: 'strict_date' },
    stops: { type: 'object', enabled: false },
    departures: {
      type: 'nested',
      dynamic: 'strict',
      properties: {
        stationCode: { type: 'keyword' },
        cityKey: { type: 'keyword' },
        downstreamCityKeys: { type: 'keyword' },
        sequence: { type: 'integer' },
        stationTimezone: { type: 'keyword' },
        originTimezone: { type: 'keyword' },
        originClock: { type: 'keyword' },
        runningDays: { type: 'integer' },
        validFrom: { type: 'keyword' },
        validUntil: { type: 'keyword' },
        departureOffsetMinutes: { type: 'integer' },
        downstreamCodes: { type: 'keyword' },
      },
    },
  },
};
const BOARDING_DATE_SCRIPT = `
LocalDate boardDate=LocalDate.parse(params.date);
ZoneId originZone=ZoneId.of(doc['departures.originTimezone'].value);
ZoneId boardZone=ZoneId.of(doc['departures.stationTimezone'].value);
LocalTime clock=LocalTime.parse(doc['departures.originClock'].value);
LocalDate first=LocalDate.parse(doc['departures.validFrom'].value);
LocalDate last=doc['departures.validUntil'].size()==0?null:LocalDate.parse(doc['departures.validUntil'].value);
long minutes=doc['departures.departureOffsetMinutes'].value;
int day=(int)(minutes/1440);
for(int delta=day-2;delta<=day+2;delta++){
 LocalDate originDate=boardDate.minusDays(delta);
 if(originDate.isBefore(first)||(last!=null&&originDate.isAfter(last)))continue;
 if(!doc['departures.runningDays'].contains((long)originDate.getDayOfWeek().getValue()))continue;
 ZonedDateTime departure=originDate.atTime(clock).atZone(originZone).plusMinutes(minutes).withZoneSameInstant(boardZone);
 if(departure.toLocalDate().equals(boardDate))return true;
}
return false;
`;

// Creates the Elasticsearch indexes and writes documents to them.
function createIndexStore(elastic, prefix) {
  const names = {
    STATION: prefix + '-stations',
    TRAIN: prefix + '-trains',
    SCHEDULE: prefix + '-schedules',
  };

  // Creates missing indexes. Returns true when they are new or their structure changed, so the
  // caller can fill them again.
  async function ensure() {
    let created = false;
    for (const [type, mappings] of Object.entries({
      STATION: station,
      TRAIN: train,
      SCHEDULE: schedule,
    })) {
      if (await elastic.indices.exists({ index: names[type] })) {
        const current = await elastic.indices.getMapping({ index: names[type] });
        if ((current[names[type]].mappings._meta?.schemaVersion || 1) < SCHEMA_VERSION) {
          // Additive mapping upgrade. Retain old documents and rebuild their new fields.
          await elastic.indices.putMapping({ index: names[type], ...mappings });
          created = true;
        }

        continue;
      }

      try {
        await elastic.indices.create({
          index: names[type],
          settings: {
            number_of_shards: 1,
            number_of_replicas: 0,
            index: { max_inner_result_window: 256 },
          },
          mappings,
        });
        created = true;
      } catch (error) {
        if (error.meta?.body?.error?.type !== 'resource_already_exists_exception') throw error;
      }
    }

    return created;
  }

  // Marks the indexes as using the current structure.
  async function markSchemaReady() {
    // Mark only after PostgreSQL rebuild jobs have been queued. A crash before this
    // acknowledgement safely queues another rebuild on the next startup.
    for (const index of Object.values(names)) {
      await elastic.indices.putMapping({ index, _meta: { schemaVersion: SCHEMA_VERSION } });
    }
  }

  // Saves a document. The version number makes Elasticsearch ignore an older copy that arrives
  // late.
  async function write(type, id, document) {
    if (!Number.isSafeInteger(document.indexRevision) || document.indexRevision < 1) {
      throw new Error('Invalid index revision');
    }

    try {
      await elastic.index({
        index: names[type],
        id,
        document,
        version: document.indexRevision,
        version_type: 'external_gte',
      });
    } catch (error) {
      if (error.meta?.body?.error?.type !== 'version_conflict_engine_exception') throw error;
    }
  }

  // Makes recent writes visible to searches.
  async function refresh() {
    await elastic.indices.refresh({ index: Object.values(names).join(',') });
  }

  return { names, ensure, markSchemaReady, write, refresh, elastic };
}

module.exports = { createIndexStore, BOARDING_DATE_SCRIPT };
