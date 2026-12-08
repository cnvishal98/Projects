"""Local currency of a country (ISO 4217), used to find a 5 Key's local currency (LC) from its site's country when the
Site master does not give one. Names are matched case-insensitively; a few common spellings are listed."""

COUNTRY_CURRENCY = {
    # euro area
    "austria": "EUR", "belgium": "EUR", "croatia": "EUR", "cyprus": "EUR", "estonia": "EUR", "finland": "EUR",
    "france": "EUR", "germany": "EUR", "greece": "EUR", "ireland": "EUR", "italy": "EUR", "latvia": "EUR",
    "lithuania": "EUR", "luxembourg": "EUR", "malta": "EUR", "netherlands": "EUR", "the netherlands": "EUR",
    "portugal": "EUR", "slovakia": "EUR", "slovenia": "EUR", "spain": "EUR", "montenegro": "EUR", "kosovo": "EUR",
    # rest of Europe
    "united kingdom": "GBP", "uk": "GBP", "great britain": "GBP", "england": "GBP", "switzerland": "CHF",
    "norway": "NOK", "sweden": "SEK", "denmark": "DKK", "iceland": "ISK", "poland": "PLN", "czech republic": "CZK",
    "czechia": "CZK", "hungary": "HUF", "romania": "RON", "bulgaria": "BGN", "serbia": "RSD", "bosnia and herzegovina": "BAM",
    "north macedonia": "MKD", "albania": "ALL", "moldova": "MDL", "ukraine": "UAH", "belarus": "BYN", "russia": "RUB",
    "russian federation": "RUB", "turkey": "TRY", "turkiye": "TRY", "türkiye": "TRY", "georgia": "GEL",
    "armenia": "AMD", "azerbaijan": "AZN", "kazakhstan": "KZT", "uzbekistan": "UZS",
    # Americas
    "united states": "USD", "united states of america": "USD", "usa": "USD", "us": "USD", "canada": "CAD",
    "mexico": "MXN", "brazil": "BRL", "argentina": "ARS", "chile": "CLP", "colombia": "COP", "peru": "PEN",
    "ecuador": "USD", "bolivia": "BOB", "paraguay": "PYG", "uruguay": "UYU", "venezuela": "VES",
    "guatemala": "GTQ", "costa rica": "CRC", "panama": "PAB", "honduras": "HNL", "nicaragua": "NIO",
    "el salvador": "USD", "dominican republic": "DOP", "jamaica": "JMD", "trinidad and tobago": "TTD",
    "puerto rico": "USD", "cuba": "CUP", "haiti": "HTG",
    # Middle East and Africa
    "united arab emirates": "AED", "uae": "AED", "saudi arabia": "SAR", "qatar": "QAR", "kuwait": "KWD",
    "bahrain": "BHD", "oman": "OMR", "jordan": "JOD", "lebanon": "LBP", "israel": "ILS", "iraq": "IQD",
    "iran": "IRR", "egypt": "EGP", "morocco": "MAD", "algeria": "DZD", "tunisia": "TND", "libya": "LYD",
    "nigeria": "NGN", "ghana": "GHS", "ivory coast": "XOF", "cote d'ivoire": "XOF", "côte d'ivoire": "XOF",
    "senegal": "XOF", "mali": "XOF", "burkina faso": "XOF", "benin": "XOF", "togo": "XOF", "niger": "XOF",
    "cameroon": "XAF", "gabon": "XAF", "congo": "XAF", "chad": "XAF", "democratic republic of the congo": "CDF",
    "kenya": "KES", "uganda": "UGX", "tanzania": "TZS", "rwanda": "RWF", "ethiopia": "ETB", "south africa": "ZAR",
    "namibia": "NAD", "botswana": "BWP", "zambia": "ZMW", "zimbabwe": "ZWL", "mozambique": "MZN", "angola": "AOA",
    "madagascar": "MGA", "mauritius": "MUR", "sudan": "SDG",
    # Asia Pacific
    "china": "CNY", "hong kong": "HKD", "taiwan": "TWD", "japan": "JPY", "south korea": "KRW", "korea": "KRW",
    "india": "INR", "pakistan": "PKR", "bangladesh": "BDT", "sri lanka": "LKR", "nepal": "NPR",
    "indonesia": "IDR", "malaysia": "MYR", "singapore": "SGD", "thailand": "THB", "vietnam": "VND", "viet nam": "VND",
    "philippines": "PHP", "myanmar": "MMK", "cambodia": "KHR", "laos": "LAK", "mongolia": "MNT",
    "australia": "AUD", "new zealand": "NZD", "papua new guinea": "PGK", "fiji": "FJD",
}


def currency_of(country: str | None) -> str | None:
    return COUNTRY_CURRENCY.get((country or "").strip().lower())
