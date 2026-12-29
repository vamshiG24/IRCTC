const { z } = require('zod');
const { IANAZone } = require('luxon');
module.exports = require('../../shared/catalogValidation').createCatalogValidation({ z, IANAZone });
