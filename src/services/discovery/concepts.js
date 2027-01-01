'use strict';

/*
 * What photographs show in general. A picture always resembles some words more than others;
 * only when it fits the words searched for about as well as the best of these does it count
 * as a match (see relevance.js). Changing the list changes stored numbers: raise INDEX in
 * model.js when you do.
 */
module.exports = `people|a group of friends|a family|a portrait of a man|a portrait of a woman|a child|a baby|a crowd|a selfie|a wedding|a party|people eating
people walking|people dancing|a person at a computer|a person playing a sport|a person riding a bicycle|a person riding a horse|a person swimming|a person skiing|a person surfing|a person cooking
a dog|a cat|a horse|a cow|a sheep|a bird|a duck|a fish|an insect|a butterfly|a wild animal|an elephant|a bear|a monkey|a zebra|a giraffe|a pet indoors|animals in a zoo
a mountain|a snowy landscape|a forest|a tree|a field|a flower|a garden|a park|a desert|a beach|the sea|waves|a lake|a river|a waterfall|a cave|an island|a cliff|a rock|the sky|clouds|a sunset|the night sky|stars|the moon|rain|fog|snow|ice|autumn leaves|grass
a city street|a skyline|a tall building|a house|an old building|a church|a castle|a temple|a statue|a monument|ruins|a bridge|a tower|a clock|a square|a market|a shop|a restaurant|a train station|an airport|a harbour|a road|a tunnel|a stairway|a door|a window|a wall|graffiti|a construction site|a farm|a village
a living room|a kitchen|a bedroom|a bathroom|an office|a classroom|a museum|a painting|a theatre stage|a concert|a stadium|a swimming pool|a playground|a gym|a hospital|a library|a workshop
a car|a bus|a truck|a train|a motorcycle|a bicycle|an airplane|a helicopter|a boat|a ship|a tractor|the inside of a vehicle|traffic|a traffic sign
food on a plate|a cake|bread|a pizza|a sandwich|meat|a salad|fruit|vegetables|a dessert|ice cream|soup|noodles|sushi|a cup of coffee|a glass of wine|a bottle|a table set for dinner|a barbecue
a chair|a table|a sofa|a bed|a lamp|a book|a newspaper|a phone|a computer|a television|a camera|a keyboard|a toy|a teddy bear|a ball|a balloon|a gift|a bag|a suitcase|an umbrella|shoes|a hat|glasses|clothes|a dress|a uniform|jewellery|a watch|a tool|a machine|a musical instrument|a guitar|a piano
a christmas tree|decorations|fireworks|candles|a costume|a flag|a parade|a football match|a tennis match|a baseball game|a skateboarder|a kite|a tent|a campfire|a hike|a runner|a mountain biker
a document|a page of text|a screenshot|a map|a sign with writing|a drawing|a pattern|a texture|an abstract picture|a black and white photo|a blurry photo|a dark photo|a close-up|hands|feet|a face|an aerial view|a reflection|a shadow|smoke|fire|a light`
  .split(/[|\n]/);
