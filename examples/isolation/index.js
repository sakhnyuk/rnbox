import React, {useEffect, useState} from 'react';
import {AppRegistry, Text} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {name} from './app.json';
import {role} from './role.json';
import {probe} from './probe';

function StorageProbe() {
  const [status, setStatus] = useState('Reading storage');
  useEffect(() => {
    probe(AsyncStorage, role).then(setStatus, error => setStatus(`${role} failed: ${error.message}`));
  }, []);
  return <Text testID="storage-result" accessibilityLabel={status}>{status}</Text>;
}

AppRegistry.registerComponent(name, () => StorageProbe);
