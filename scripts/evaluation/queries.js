'use strict';

/*
 * Searches with known answers on the photos of COCO val2017 (https://cocodataset.org), which
 * people took themselves. Each photo there has complete labels for 80 kinds of things and
 * five descriptions by different people.
 *
 *   scenes   [words, [patterns that must all occur in one description]]. A photo is relevant
 *            when two of its five descriptions fit, and undecided with one
 *   absent   things no photo of the set is described as showing; checked when it is run
 */
const child = 'child|children|kids?|boys?|girls?|toddlers?|bab(y|ies)';
const water = 'ocean|sea|beach|water|bay|shore|lake';
exports.scenes = [
  ['sunset over the sea', ['sunset|dusk|sun sets?|setting sun|sun setting|sunrise', water]],
  ['snowy mountains', ['snow\\w*', 'mountains?|peaks?|hill\\w*|alps']],
  ['children playing in a park', [child, 'park|playground|grass|field|play\\w*']],
  ['a birthday cake', ['birthday|candles?', 'cakes?']],
  ['dogs at the beach', ['dogs?|pupp(y|ies)', 'beach|sand\\w*|ocean|sea|shore']],
  ['historical buildings', ['old|historic\\w*|ancient|castle|cathedral|church|ornate|gothic|palace|brick|stone', 'buildings?|castle|cathedral|church|palace|tower']],
  ['boats on a lake', ['boats?|canoes?|kayaks?|sailboats?', 'lake|water|river|harbou?r|bay|dock\\w*']],
  ['food on a plate', ['food|meals?|sandwich\\w*|meat|vegetables?|dinner|breakfast|lunch|pizza|pasta|rice|salad', 'plates?|dish\\w*|platter']],
  ['skiing', ['ski|skis|skiing|skiers?']],
  ['surfing a wave', ['surf\\w*', 'waves?']],
  ['a wedding', ['weddings?|bride|groom|married|newlyweds?']],
  ['a kitchen', ['kitchens?']],
  ['a city street at night', ['streets?|city|road|intersection', 'night|dark|evening']],
  ['playing tennis', ['tennis']],
  ['a sleeping cat', ['cats?|kittens?', 'sleep\\w*|asleep|laying|lying|lays|curled|nap\\w*|rest\\w*']],
  ['a clock tower', ['clocks?', 'tower|building|steeple|church']],
  ['flowers in a vase', ['flowers?|roses?|tulips?|bouquet', 'vases?|jars?|pots?']],
  ['people eating together', ['people|group|family|friends|couple|men|women', 'eat\\w*|dinner|meals?|dining|lunch|food|restaurant']],
  ['riding a horse', ['horses?|horseback', 'rid\\w+|jockeys?|horseback']],
  ['sheep in a field', ['sheep|lambs?', 'fields?|grass\\w*|pasture|hill\\w*|meadow']],
  ['a train at the station', ['trains?', 'station|platform']],
  ['flying a kite', ['kites?']],
  ['black and white photo', ['black and white', 'photo\\w*|picture|image|shot']],
  ['a woman holding an umbrella', ['wom[ae]n|girls?|lady|ladies', 'umbrellas?|parasols?']],
  ['a snowboarder in the air', ['snowboard\\w*', 'air|jump\\w*|tricks?|fly\\w*|flip']],
  ['a fruit market', ['fruits?|bananas?|vegetables?|produce|oranges?|apples?', 'market|stands?|sale|store|display\\w*|vendor|stall']],
  ['a bathroom', ['bathrooms?|toilets?|restroom']],
  ['a man in a suit', ['m[ae]n|guy|gentlem[ae]n|groom', 'suits?|tie|tuxedo']],
  ['a baby', ['bab(y|ies)|infants?']],
  ['playing baseball', ['baseball']],
  ['a rainy street', ['rain\\w*|wet', 'streets?|road|sidewalk|city|umbrellas?']],
  ['a bedroom', ['bedrooms?|beds?']],
];
exports.absent = [['penguins', 'penguins?'], ['a submarine', 'submarines?'], ['fireworks', 'fireworks?'], ['playing the violin', 'violins?|cello|fiddle'], ['camels in the desert', 'camels?'], ['the pyramids', 'pyramids?'],
  ['the Eiffel Tower', 'eiffel'], ['an astronaut', 'astronauts?'], ['a volcano erupting', 'volcano\\w*|lava'], ['jellyfish', 'jellyfish'], ['a hot air balloon', 'hot[- ]air|air balloons?'], ['a waterfall', 'waterfalls?'],
  ['playing chess', 'chess'], ['a piano', 'pianos?|pianist'], ['ballet dancers', 'ballet|ballerina\\w*'], ['a rocket launch', 'rockets?'], ['a crocodile', 'crocodiles?|alligators?'], ['a kangaroo', 'kangaroos?'], ['a helicopter', 'helicopters?'],
  ['a peacock', 'peacocks?'], ['an aquarium', 'aquariums?|fish tank'], ['a rainbow', 'rainbows?'], ['ice hockey', 'hockey'], ['playing golf', 'golf\\w*'], ['a cave', 'caves?|cavern'], ['a spider web', 'spiders?|cobwebs?'],
  ['an owl', 'owls?'], ['a tiger', 'tigers?'], ['a lion', 'lions?'], ['a dolphin', 'dolphins?'], ['a whale', 'whales?'], ['a butterfly', 'butterfl\\w*'], ['mushrooms in the forest', 'forest mushrooms?|wild mushrooms?|toadstools?'], ['a snowman', 'snowm[ae]n'],
  ['northern lights', 'aurora|northern lights'], ['a cactus', 'cactus\\w*|cacti'], ['a windmill', 'windmills?|wind turbines?'], ['a campfire', 'campfires?|bonfires?'], ['scuba diving', 'scuba|divers?|snorkel\\w*'], ['a sandcastle', 'sand ?castles?'],
  ['a carousel', 'carousels?|merry[- ]go'], ['a graduation ceremony', 'graduat\\w*|diploma'], ['a tank', 'tanks?|army vehicle'], ['a roller coaster', 'roller ?coasters?'], ['bowling', 'bowling'], ['a turtle', 'turtles?|tortoises?']];

/*
 * The second set, written after the limits in relevance.js were settled and used only on photos
 * that had no part in choosing them. Do not tune on it; write a third one instead.
 */
exports.fresh = {
  indoor: [['a living room', ['living room|couch|sofa', 'room|table|tv|television|lamp|rug']], ['a desk with a computer', ['desk\\w*', 'computers?|laptops?|monitors?']], ['a kitchen', ['kitchens?']], ['a bathroom', ['bathrooms?|toilets?|restroom']], ['a bedroom', ['bedrooms?|beds?']], ['a store', ['stores?|shops?|supermarket']], ['a restaurant', ['restaurants?|cafe|diner|bar']]],
  food: [['pizza', ['pizzas?']], ['a birthday cake', ['birthday|candles?', 'cakes?']], ['a cup of coffee', ['coffee|latte|cappuccino']], ['a salad', ['salads?']], ['soup', ['soups?|stew|broth']], ['donuts', ['do(ugh)?nuts?']], ['fresh vegetables', ['vegetables?|broccoli|carrots?']], ['a sandwich', ['sandwich\\w*|burgers?|hamburgers?']]],
  celebrations: [['a birthday party', ['birthday|party']], ['a wedding', ['weddings?|bride|groom|married|newlyweds?']], ['a christmas tree', ['christmas|xmas']], ['cutting a cake', ['cut\\w*|slic\\w*', 'cakes?']], ['people raising glasses', ['wine|glasses|champagne|toast\\w*|beers?', 'people|group|men|women|friends|couple|holding']], ['a parade', ['parades?']]],
  night: [['a city at night', ['city|street|buildings?|road|traffic', 'night|evening|dusk']], ['lights in the dark', ['lights?|lit|lamps?', 'night|dark']], ['a sunset', ['sunset|dusk|sun sets?|setting sun|sunrise']], ['a tower lit up at night', ['tower|clock|building|church', 'night|dark|lit']]],
  outdoors: [['a snowy street', ['snow\\w*', 'streets?|road|sidewalk|city']], ['a boat on the water', ['boats?|ships?|canoes?|kayaks?|sailboats?', 'water|lake|river|sea|ocean|harbou?r']], ['cows in a field', ['cows?|cattle', 'fields?|grass\\w*|pasture|graz\\w*']], ['a person surfing', ['surf\\w*']], ['a bridge over a river', ['bridges?', 'river|water|stream|lake']], ['an old church', ['church|cathedral|steeple|chapel']]],
};
exports.freshAbsent = [['a panda', 'pandas?'], ['a koala', 'koalas?'], ['a hedgehog', 'hedgehogs?'], ['a flamingo', 'flamingos?'], ['a lobster', 'lobsters?'], ['a skeleton', 'skeletons?'], ['a trumpet', 'trumpets?'], ['a harp', 'harps?'], ['an accordion', 'accordions?'], ['drums', 'drums?|drummer'],
  ['an igloo', 'igloos?'], ['the Taj Mahal', 'taj'], ['the Statue of Liberty', 'liberty'], ['the Great Wall of China', 'great wall'], ['sumo wrestlers', 'sumo|wrestl\\w*'], ['fencing', 'fencers?|epee'], ['archery', 'arch\\w+ target|archers?|archery'], ['a boxing match', 'box(ing|ers?)'], ['rock climbing', 'climbers?|rock climb\\w*'],
  ['a parachute', 'parachut\\w*'], ['a hang glider', 'gliders?'], ['a telescope', 'telescopes?'], ['a microscope', 'microscopes?'], ['a sewing machine', 'sewing'], ['a tornado', 'tornado\\w*'], ['lightning', 'lightning'], ['a glacier', 'glaciers?|iceberg'], ['a coral reef', 'coral|reef'], ['a sunflower field', 'sunflowers?'], ['a scorpion', 'scorpions?'],
  ['an octopus', 'octopus|squid'], ['a seahorse', 'seahorses?'], ['a beaver', 'beavers?'], ['a snake', 'snakes?'], ['a frog', 'frogs?'], ['oil painting of a battle', 'battle']];
/** The same searches in other languages: [English words in `scenes` or `fresh`, translations]. */
exports.languages = {
  Spanish: { 'a kitchen': 'una cocina', pizza: 'pizza', 'a sunset': 'una puesta de sol', 'a bathroom': 'un baño', 'a wedding': 'una boda', 'cows in a field': 'vacas en un campo', 'a birthday cake': 'un pastel de cumpleaños', 'a boat on the water': 'un barco en el agua', 'a sandwich': 'un sándwich', 'an old church': 'una iglesia antigua' },
  German: { 'a kitchen': 'eine Küche', pizza: 'Pizza', 'a sunset': 'ein Sonnenuntergang', 'a bathroom': 'ein Badezimmer', 'a wedding': 'eine Hochzeit', 'cows in a field': 'Kühe auf einer Wiese', 'a birthday cake': 'eine Geburtstagstorte', 'a boat on the water': 'ein Boot auf dem Wasser', 'a sandwich': 'ein belegtes Brot', 'an old church': 'eine alte Kirche' },
  French: { 'a kitchen': 'une cuisine', pizza: 'pizza', 'a sunset': 'un coucher de soleil', 'a bathroom': 'une salle de bain', 'a wedding': 'un mariage', 'cows in a field': 'des vaches dans un champ', 'a birthday cake': 'un gâteau d’anniversaire', 'a boat on the water': 'un bateau sur l’eau', 'a sandwich': 'un sandwich', 'an old church': 'une vieille église' },
  Hebrew: { 'a kitchen': 'מטבח', pizza: 'פיצה', 'a sunset': 'שקיעה', 'a bathroom': 'חדר אמבטיה', 'a wedding': 'חתונה', 'cows in a field': 'פרות בשדה', 'a birthday cake': 'עוגת יום הולדת', 'a boat on the water': 'סירה על המים', 'a sandwich': 'כריך', 'an old church': 'כנסייה עתיקה' },
  Chinese: { 'a kitchen': '厨房', pizza: '披萨', 'a sunset': '日落', 'a bathroom': '浴室', 'a wedding': '婚礼', 'cows in a field': '田野里的牛', 'a birthday cake': '生日蛋糕', 'a boat on the water': '水上的船', 'a sandwich': '三明治', 'an old church': '古老的教堂' },
};
